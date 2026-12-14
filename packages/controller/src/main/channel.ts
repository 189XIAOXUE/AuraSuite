import * as net from "net";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * 控制器侧通道服务端 —— 监听本地端口, 接受载荷反向连入。
 *
 * 协议与载荷侧对称 (JSON Lines):
 *   请求: { id, method, payload }      → 响应: { id, ok, data | error }
 *   事件: { event, payload }           → 单向推送
 *
 * 安全: 只绑定 127.0.0.1, 不对外暴露。端口写入用户数据目录的
 * controller.port 文件, 载荷启动时读取该文件回连。
 */

export interface ChannelMessage {
  id?: number;
  method?: string;
  event?: string;
  payload?: unknown;
  ok?: boolean;
  data?: unknown;
  error?: string;
}

/** 方法处理函数 */
export type MethodHandler = (payload: unknown) => unknown | Promise<unknown>;

export interface ControllerChannelOptions {
  port?: number;
  host?: string;
  /** 载荷连入后的回调 */
  onPayloadConnected?: (info: PayloadInfo) => void;
  /** 载荷断开后的回调 */
  onPayloadDisconnected?: (info: PayloadInfo) => void;
}

export interface PayloadInfo {
  pid: number;
  version: string;
  connectedAt: number;
}

export class ControllerChannel {
  private server: net.Server | null = null;
  private sockets = new Map<net.Socket, PayloadInfo>();
  private handlers = new Map<string, MethodHandler>();
  private eventListeners = new Map<string, Array<(p: unknown) => void>>();
  private buffers = new Map<net.Socket, Buffer>();
  /** 等待响应的服务端发起请求 */
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
      method: string;
    }
  >();
  private nextRequestId = 1;

  readonly host: string;
  readonly port: number;
  private readonly options: ControllerChannelOptions;

  constructor(options: ControllerChannelOptions = {}) {
    this.options = options;
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 22987;
  }

  /** 注册方法处理器 */
  on(method: string, handler: MethodHandler): void {
    this.handlers.set(method, handler);
  }

  /** 订阅载荷侧事件 */
  subscribe(event: string, handler: (p: unknown) => void): () => void {
    const list = this.eventListeners.get(event) ?? [];
    list.push(handler);
    this.eventListeners.set(event, list);
    return () => {
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
    };
  }

  /** 是否已有载荷连入 */
  get hasPayload(): boolean {
    return this.sockets.size > 0;
  }

  /** 已连入的载荷信息 */
  get payloads(): PayloadInfo[] {
    return [...this.sockets.values()];
  }

  /**
   * 向已连入的载荷发起方法请求并等待响应。
   *
   * @param method 方法名
   * @param payload 参数
   * @param timeoutMs 超时
   */
  request<T = unknown>(
    method: string,
    payload?: unknown,
    timeoutMs = 8000
  ): Promise<T> {
    const socket = this.firstPayloadSocket();
    if (!socket) {
      return Promise.reject(new Error("载荷未连入"));
    }

    return new Promise<T>((resolve, reject) => {
      const id = this.nextRequestId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`请求超时: ${method}`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer, method });
      try {
        socket.write(JSON.stringify({ id, method, payload }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  /** 第一个已连入载荷的 socket */
  private firstPayloadSocket(): net.Socket | null {
    for (const socket of this.sockets.keys()) {
      if (!socket.destroyed) return socket;
    }
    return null;
  }

  /** 启动监听 */
  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.handleConnection(socket));
      server.on("error", reject);
      server.listen(this.port, this.host, () => {
        this.server = server;
        // 实际端口 (port=0 时由系统分配)
        const addr = server.address();
        if (addr && typeof addr === "object") {
          (this as { port: number }).port = addr.port;
        }
        this.writePortFile();
        resolve();
      });
    });
  }

  /** 关闭服务端 */
  close(): Promise<void> {
    for (const socket of this.sockets.keys()) socket.destroy();
    this.sockets.clear();

    // 拒绝所有未决请求, 不留悬挂 promise
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("通道已关闭"));
    }
    this.pending.clear();

    return new Promise((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
      this.server = null;
    });
  }

  /** 向所有载荷推送事件 */
  broadcast(event: string, payload: unknown): void {
    const line = JSON.stringify({ event, payload }) + "\n";
    for (const socket of this.sockets.keys()) {
      if (!socket.destroyed) socket.write(line);
    }
  }

  /** 端口文件路径: %USERPROFILE%\Documents\HugoAura\controller.port */
  private portFilePath(): string {
    const home = process.env.USERPROFILE || os.homedir();
    return path.join(home, "Documents", "HugoAura", "controller.port");
  }

  private writePortFile(): void {
    try {
      const file = this.portFilePath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, String(this.port), "utf8");
    } catch (err) {
      console.error("[AuraSuite / Channel] 端口文件写入失败:", err);
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.buffers.set(socket, Buffer.alloc(0));

    socket.on("data", (chunk) => {
      const prev = this.buffers.get(socket) ?? Buffer.alloc(0);
      this.buffers.set(socket, Buffer.concat([prev, chunk]));

      let idx: number;
      // 每轮重新读 this.buffers —— 若把 buf 提到循环外, 推进缓冲区后仍会
      // 用旧 buf 找同一个换行, 陷入死循环 (socket 缓冲无限增长 → OOM)。
      while ((idx = (this.buffers.get(socket) ?? Buffer.alloc(0)).indexOf(0x0a)) !== -1) {
        const buf = this.buffers.get(socket) ?? Buffer.alloc(0);
        const line = buf.subarray(0, idx).toString("utf8").trim();
        this.buffers.set(socket, buf.subarray(idx + 1));
        if (!line) continue;
        let message: ChannelMessage;
        try {
          message = JSON.parse(line) as ChannelMessage;
        } catch {
          continue;
        }
        void this.handleMessage(socket, message);
      }

      // 防御: 未闭合的半条消息不应无限累积 (单条上限 4 MiB)
      if ((this.buffers.get(socket)?.length ?? 0) > 4 * 1024 * 1024) {
        console.error("[AuraSuite / Channel] 单条消息超过 4 MiB, 断开该连接");
        this.buffers.set(socket, Buffer.alloc(0));
        socket.destroy();
      }
    });

    socket.on("error", () => {
      /* 连接错误在 close 里统一处理 */
    });

    socket.on("close", () => {
      const info = this.sockets.get(socket);
      this.sockets.delete(socket);
      this.buffers.delete(socket);
      if (info) this.options.onPayloadDisconnected?.(info);
    });
  }

  private async handleMessage(
    socket: net.Socket,
    message: ChannelMessage
  ): Promise<void> {
    // 载荷握手 —— 只有完成握手的连接才算载荷
    if (message.event === "hello") {
      const payload = (message.payload ?? {}) as {
        role?: string;
        pid?: number;
        version?: string;
      };
      if (payload.role !== "payload") {
        // 非载荷连接 (例如探测端口是否开放), 直接关闭
        socket.destroy();
        return;
      }
      const info: PayloadInfo = {
        pid: payload.pid ?? 0,
        version: payload.version ?? "unknown",
        connectedAt: Date.now(),
      };
      this.sockets.set(socket, info);
      this.options.onPayloadConnected?.(info);

      // 握手事件同样要投递给订阅者 —— 载荷用 hello 事件表明身份,
      // 订阅方 (如渲染层) 需要知道载荷已上线
      const listeners = this.eventListeners.get(message.event!) ?? [];
      for (const handler of listeners) {
        try {
          handler(message.payload);
        } catch (err) {
          console.error(
            `[AuraSuite / Channel] 事件处理失败 (${message.event}):`,
            err
          );
        }
      }

      this.respond(socket, { id: 0, ok: true, data: { accepted: true } });
      return;
    }

    // 响应 (对我方发起的请求)
    if (
      typeof message.id === "number" &&
      message.id !== 0 &&
      this.pending.has(message.id)
    ) {
      const entry = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.data);
      else entry.reject(new Error(message.error ?? "未知错误"));
      return;
    }

    // 载荷发来的方法请求 —— 交给本地方法表处理
    if (typeof message.method === "string") {
      const handler = this.handlers.get(message.method);
      if (!handler) {
        this.respond(socket, {
          id: message.id ?? 0,
          ok: false,
          error: `未知方法: ${message.method}`,
        });
        return;
      }
      try {
        const data = await handler(message.payload);
        this.respond(socket, { id: message.id ?? 0, ok: true, data });
      } catch (err) {
        this.respond(socket, {
          id: message.id ?? 0,
          ok: false,
          error: (err as Error).message,
        });
      }
      return;
    }

    // 事件
    if (typeof message.event === "string") {
      const list = this.eventListeners.get(message.event) ?? [];
      for (const handler of list) {
        try {
          handler(message.payload);
        } catch (err) {
          console.error(
            `[AuraSuite / Channel] 事件处理失败 (${message.event}):`,
            err
          );
        }
      }
    }
  }

  private respond(socket: net.Socket, message: ChannelMessage): void {
    if (socket.destroyed) return;
    socket.write(JSON.stringify(message) + "\n");
  }
}
