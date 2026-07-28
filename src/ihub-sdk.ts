/*
 * Minimal, auditable iHub v1 frontend bridge snapshot.
 *
 * Archive Tools exposes only frontend command registration and lifecycle
 * notifications. It deliberately has no filesystem, shell, network,
 * clipboard, process, or native-binary capability.
 */

export type JsonPrimitive = string | number | boolean | null;
export type Json = JsonPrimitive | Json[] | { [key: string]: Json };

export interface Disposable {
  dispose(): void | Promise<void>;
}

export interface CommandDefinition {
  id: string;
  title: string;
  subtitle?: string;
  keywords?: string[];
  execution?: "frontend" | "native";
}

export interface CommandInvocation {
  requestId: string;
  commandId: string;
  input?: Json;
  context?: Record<string, Json>;
}

export interface CommandResult {
  message?: string;
  data?: Json;
  close?: boolean;
}

export type CommandHandler = (
  invocation: CommandInvocation,
) => CommandResult | void | Promise<CommandResult | void>;

interface HostRequest {
  pluginId: string;
  method: string;
  params?: Json;
}

type Unlisten = () => void | Promise<void>;

interface HostBridge {
  call<T = unknown>(request: HostRequest): Promise<T>;
  listen<T = unknown>(event: string, listener: (payload: T) => void | Promise<void>): Promise<Unlisten>;
}

interface InjectedHostApi {
  call<T = unknown>(request: HostRequest): Promise<T>;
  listen<T = unknown>(event: string, listener: (payload: T) => void | Promise<void>): Promise<Unlisten>;
}

export interface PluginContext {
  readonly pluginId: string;
  readonly commands: {
    register(definition: CommandDefinition, handler: CommandHandler): Promise<Disposable>;
  };
}

export interface BootstrapOptions {
  bridge?: HostBridge;
  onError?: (error: unknown) => void;
}

declare global {
  interface Window {
    __IHUB_PLUGIN_API__?: InjectedHostApi;
  }
}

const REQUEST_CHANNEL = "ihub-plugin-bridge/v1";
const RESPONSE_CHANNEL = "ihub-host-bridge/v1";
const CALL_TIMEOUT_MS = 30_000;

function toJson(value: unknown): Json {
  return value as Json;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function commandEventName(pluginId: string): string {
  return `ihub://plugin/${pluginId}/command`;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(reason: Error): void;
  timeout: number;
}

function createFrameBridge(): HostBridge {
  const hostWindow = window.parent;
  const pending = new Map<string, PendingCall>();
  const listeners = new Map<string, Set<(payload: unknown) => void | Promise<void>>>();
  let sequence = 0;

  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.source !== hostWindow || !isRecord(event.data) || event.data.channel !== RESPONSE_CHANNEL) {
      return;
    }
    const message = event.data;
    if (message.type === "event" && typeof message.name === "string") {
      void Promise.all([...(listeners.get(message.name) ?? [])].map((listener) => listener(message.payload)));
      return;
    }
    if (message.type !== "response" || typeof message.id !== "string") {
      return;
    }
    const pendingCall = pending.get(message.id);
    if (!pendingCall) {
      return;
    }
    pending.delete(message.id);
    window.clearTimeout(pendingCall.timeout);
    if (message.ok === true) {
      pendingCall.resolve(message.result);
    } else {
      pendingCall.reject(new Error(typeof message.error === "string" ? message.error : "iHub host call failed."));
    }
  });

  return {
    call<T>(request: HostRequest): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const id = `frame-${Date.now().toString(36)}-${(sequence++).toString(36)}`;
        const timeout = window.setTimeout(() => {
          pending.delete(id);
          reject(new Error("iHub host call timed out."));
        }, CALL_TIMEOUT_MS);
        pending.set(id, { resolve: (value) => resolve(value as T), reject, timeout });
        hostWindow.postMessage({ channel: REQUEST_CHANNEL, type: "call", id, request }, "*");
      });
    },
    async listen<T>(event: string, listener: (payload: T) => void | Promise<void>): Promise<Unlisten> {
      const callbacks = listeners.get(event) ?? new Set<(payload: unknown) => void | Promise<void>>();
      const wrapped = listener as (payload: unknown) => void | Promise<void>;
      callbacks.add(wrapped);
      listeners.set(event, callbacks);
      return () => {
        callbacks.delete(wrapped);
        if (callbacks.size === 0) {
          listeners.delete(event);
        }
      };
    },
  };
}

export function hasIHubHost(): boolean {
  return typeof window !== "undefined" && Boolean(window.__IHUB_PLUGIN_API__ || window.parent !== window);
}

function getHostBridge(): HostBridge {
  if (typeof window === "undefined") {
    throw new Error("iHub plugins need a browser WebView or an explicit preview bridge.");
  }
  if (window.__IHUB_PLUGIN_API__) {
    return window.__IHUB_PLUGIN_API__;
  }
  if (window.parent !== window) {
    return createFrameBridge();
  }
  throw new Error("The iHub host bridge was not found.");
}

export function createDevelopmentBridge(): HostBridge {
  const listeners = new Map<string, Set<(payload: unknown) => void | Promise<void>>>();
  return {
    async call<T>(): Promise<T> {
      return undefined as T;
    },
    async listen<T>(event: string, listener: (payload: T) => void | Promise<void>): Promise<Unlisten> {
      const callbacks = listeners.get(event) ?? new Set<(payload: unknown) => void | Promise<void>>();
      const wrapped = listener as (payload: unknown) => void | Promise<void>;
      callbacks.add(wrapped);
      listeners.set(event, callbacks);
      return () => {
        callbacks.delete(wrapped);
        if (callbacks.size === 0) {
          listeners.delete(event);
        }
      };
    },
  };
}

class Runtime implements Disposable {
  readonly context: PluginContext;
  private readonly handlers = new Map<string, CommandHandler>();
  private readonly unlisten: Unlisten[] = [];
  private commandListenerReady = false;
  private disposed = false;

  constructor(
    private readonly pluginId: string,
    private readonly bridge: HostBridge,
    private readonly onError: (error: unknown) => void,
  ) {
    this.context = {
      pluginId,
      commands: { register: (definition, handler) => this.registerCommand(definition, handler) },
    };
  }

  async activate(activate: (context: PluginContext) => void | Promise<void>): Promise<void> {
    await activate(this.context);
    await this.call("lifecycle.ready");
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    await Promise.all([...this.handlers.keys()].map((commandId) => this.call("commands.unregister", { commandId }).catch(this.onError)));
    this.handlers.clear();
    await Promise.all(this.unlisten.splice(0).map((dispose) => Promise.resolve(dispose())));
    this.disposed = true;
    await this.bridge.call({ pluginId: this.pluginId, method: "lifecycle.dispose" }).catch(this.onError);
  }

  private async registerCommand(definition: CommandDefinition, handler: CommandHandler): Promise<Disposable> {
    this.assertActive();
    if (this.handlers.has(definition.id)) {
      throw new Error(`Command \"${definition.id}\" is already registered by ${this.pluginId}.`);
    }
    await this.ensureCommandListener();
    this.handlers.set(definition.id, handler);
    try {
      await this.call("commands.register", { definition: toJson(definition) });
    } catch (error) {
      this.handlers.delete(definition.id);
      throw error;
    }
    let registrationDisposed = false;
    return {
      dispose: async () => {
        if (registrationDisposed || this.disposed) {
          return;
        }
        registrationDisposed = true;
        this.handlers.delete(definition.id);
        await this.call("commands.unregister", { commandId: definition.id });
      },
    };
  }

  private async ensureCommandListener(): Promise<void> {
    if (this.commandListenerReady) {
      return;
    }
    const dispose = await this.bridge.listen<CommandInvocation>(commandEventName(this.pluginId), (invocation) =>
      this.handleCommand(invocation),
    );
    this.unlisten.push(dispose);
    this.commandListenerReady = true;
  }

  private async handleCommand(invocation: CommandInvocation): Promise<void> {
    const handler = this.handlers.get(invocation.commandId);
    if (!handler) {
      await this.respond(invocation.requestId, false, undefined, `Unknown command: ${invocation.commandId}`);
      return;
    }
    try {
      const result = await handler(invocation);
      await this.respond(invocation.requestId, true, result ?? {});
    } catch (error) {
      this.onError(error);
      await this.respond(invocation.requestId, false, undefined, errorMessage(error));
    }
  }

  private async respond(requestId: string, ok: boolean, result?: CommandResult, error?: string): Promise<void> {
    await this.call("commands.complete", {
      requestId,
      ok,
      result: result === undefined ? null : toJson(result),
      error: error ?? null,
    });
  }

  private async call<T = void>(method: string, params?: unknown): Promise<T> {
    this.assertActive();
    return this.bridge.call<T>({
      pluginId: this.pluginId,
      method,
      params: params === undefined ? undefined : toJson(params),
    });
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new Error(`Plugin runtime for ${this.pluginId} has already been disposed.`);
    }
  }
}

export async function bootstrapPlugin(
  pluginId: string,
  activate: (context: PluginContext) => void | Promise<void>,
  options: BootstrapOptions = {},
): Promise<Disposable> {
  const onError = options.onError ?? ((error: unknown) => console.error(`[${pluginId}]`, error));
  const runtime = new Runtime(pluginId, options.bridge ?? getHostBridge(), onError);
  try {
    await runtime.activate(activate);
    return runtime;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
