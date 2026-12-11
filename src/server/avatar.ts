import WebSocket from 'ws';
import type { EventBus } from './event-bus.js';

export interface AvatarProvider {
  connect(): Promise<void>;
  disconnect(): void;
  setLipSync(value: number): void;
  setIdle(enabled: boolean): void;
  readonly isConnected: boolean;
}

export class DisabledAvatarProvider implements AvatarProvider {
  get isConnected() { return false; }
  async connect() {}
  disconnect() {}
  setLipSync() {}
  setIdle() {}
}

export interface VtsAuthStorage {
  getToken(): string;
  setToken(token: string): Promise<void> | void;
}

export class VTubeStudioProvider implements AvatarProvider {
  private socket?: WebSocket;
  private connected = false;
  private authenticated = false;
  private reconnectTimer?: NodeJS.Timeout;
  private intentionalClose = false;
  private connecting?: Promise<void>;
  private connectionEpoch = 0;
  private pendingRequests = new Map<string, (resp: any) => void>();

  constructor(
    private url: string,
    private bus: EventBus,
    private storage?: VtsAuthStorage,
  ) {}

  get isConnected() {
    return this.connected && this.authenticated;
  }

  private closeSocket() {
    const socket = this.socket;
    this.socket = undefined;
    this.connected = false;
    this.authenticated = false;
    this.rejectPending();
    // ws emits an asynchronous error when closing a CONNECTING socket.
    // Leave its error listener attached, even after relinquishing ownership.
    socket?.close();
  }

  private rejectPending() {
    for (const complete of this.pendingRequests.values()) complete(undefined);
    this.pendingRequests.clear();
  }

  async connect(): Promise<void> {
    // Coalesce concurrent UI/API connect requests and ignore callbacks from a
    // superseded connection attempt.
    if (this.connecting) return this.connecting;
    const epoch = ++this.connectionEpoch;
    this.connecting = this.openConnection(epoch).finally(() => {
      if (this.connectionEpoch === epoch) this.connecting = undefined;
    });
    return this.connecting;
  }

  private openConnection(epoch: number): Promise<void> {
    this.intentionalClose = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const wasConnected = this.connected;
    this.closeSocket();
    if (wasConnected) this.bus.emit('AVATAR_DISCONNECTED', undefined);

    return new Promise<void>((resolve) => {
      try {
        this.socket = new WebSocket(this.url);
      } catch (err) {
        this.bus.emit('LOG', { level: 'error', source: 'Avatar.VTS', message: `Ошибка создания сокета VTS: ${String(err)}` });
        this.scheduleReconnect();
        return resolve();
      }

      const socket = this.socket;
      const openTimeout = setTimeout(() => {
        if (epoch !== this.connectionEpoch || this.socket !== socket) { resolve(); return; }
        if (!this.connected) {
          // Do not call disconnect() here: it marks the close as intentional
          // and would permanently suppress reconnection after a silent timeout.
          this.closeSocket();
          this.bus.emit('LOG', {
            level: 'error',
            source: 'Avatar.VTS',
            message: `Таймаут подключения к VTube Studio (${this.url}). Убедитесь, что VTS открыт и в настройках включен API на порту 8001.`,
          });
          this.scheduleReconnect();
          resolve();
        }
      }, 4000);

      this.socket.on('open', () => {
        if (epoch !== this.connectionEpoch || this.socket !== socket) { resolve(); return; }
        clearTimeout(openTimeout);
        this.connected = true;
        this.bus.emit('LOG', { level: 'info', source: 'Avatar.VTS', message: 'WebSocket соединен с VTube Studio. Проверка авторизации...' });
        this.handshake(epoch, socket)
          .then(resolve)
          .catch((err) => {
            if (epoch !== this.connectionEpoch || this.socket !== socket) { resolve(); return; }
            this.bus.emit('LOG', { level: 'error', source: 'Avatar.VTS', message: `Ошибка авторизации VTS: ${String(err)}` });
            this.closeSocket();
            // Transient handshake failures (API disabled, protocol timeouts) keep
            // retrying; token-stage failures stay manual so VTS does not show the
            // Allow dialog again every few seconds.
            if (!(err as { authStage?: boolean }).authStage) this.scheduleReconnect();
            resolve();
          });
      });

      this.socket.on('message', (raw) => {
        if (this.socket !== socket) return;
        try {
          const msg = JSON.parse(raw.toString());
          this.onMessage(msg);
        } catch {
          // ignore
        }
      });

      this.socket.on('close', () => {
        clearTimeout(openTimeout);
        // A refused connection closes before open. Always release its
        // connect() promise so the next retry can create a fresh socket.
        resolve();
        if (epoch !== this.connectionEpoch || this.socket !== socket) return;
        const wasConn = this.connected;
        this.socket = undefined;
        this.connected = false;
        this.authenticated = false;
        this.rejectPending();
        if (wasConn) {
          this.bus.emit('AVATAR_DISCONNECTED', undefined);
          this.bus.emit('LOG', { level: 'info', source: 'Avatar.VTS', message: 'Соединение с VTube Studio разорвано.' });
        }
        if (!this.intentionalClose) {
          this.scheduleReconnect();
        }
      });

      this.socket.on('error', (err) => {
        if (this.socket !== socket) return;
        this.bus.emit('LOG', { level: 'error', source: 'Avatar.VTS', message: `VTS ошибка: ${err.message}` });
      });
    });
  }

  disconnect() {
    this.intentionalClose = true;
    this.connectionEpoch++;
    this.connecting = undefined;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.closeSocket();
    this.bus.emit('AVATAR_DISCONNECTED', undefined);
  }

  private scheduleReconnect() {
    if (this.intentionalClose || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, 6000);
  }

  private request<T = any>(messageType: string, data?: object): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        return reject(new Error('VTS сокет не открыт'));
      }
      const requestID = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestID);
        reject(new Error(`Таймаут запроса к VTS: ${messageType}`));
      }, 15000);

      this.pendingRequests.set(requestID, (resp) => {
        clearTimeout(timer);
        if (!resp) {
          reject(new Error('Соединение VTS закрыто.'));
        } else if (resp.messageType === 'APIError') {
          reject(new Error(`VTS API Error [${resp.data?.errorID}]: ${resp.data?.message}`));
        } else {
          resolve(resp.data);
        }
      });

      this.socket.send(JSON.stringify({
        apiName: 'VTubeStudioPublicAPI',
        apiVersion: '1.0',
        requestID,
        messageType,
        data: data ?? {},
      }));
    });
  }

  private onMessage(msg: { requestID?: string; messageType: string; data?: any }) {
    if (msg.requestID && this.pendingRequests.has(msg.requestID)) {
      const handler = this.pendingRequests.get(msg.requestID)!;
      this.pendingRequests.delete(msg.requestID);
      handler(msg);
    }
  }

  private async handshake(epoch: number, socket: WebSocket): Promise<void> {
    const superseded = () => epoch !== this.connectionEpoch || this.socket !== socket;
    const state = await this.request('APIStateRequest');
    if (superseded()) throw new Error('Соединение VTS заменено.');
    if (!state?.active) {
      throw new Error('VTS API не активен в настройках VTube Studio.');
    }

    let token = this.storage?.getToken() || '';
    if (!token) {
      this.bus.emit('LOG', {
        level: 'info',
        source: 'Avatar.VTS',
        message: 'Запрос доступа: перейдите в окно VTube Studio и нажмите [Разрешить / Allow]!',
      });
      try {
        const tokenResp = await this.request('AuthenticationTokenRequest', {
          pluginName: 'AI VTuber Framework Lite',
          pluginDeveloper: 'AIVtuberFramework',
        });
        if (superseded()) throw new Error('Соединение VTS заменено.');
        token = tokenResp?.authenticationToken ?? '';
        if (!token) throw new Error('Токен авторизации не был получен.');
        await this.storage?.setToken(token);
        if (superseded()) throw new Error('Соединение VTS заменено.');
      } catch (error) {
        // Every token request re-shows the Allow dialog in VTube Studio.
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { authStage: true });
      }
    }

    const authResp = await this.request('AuthenticationRequest', {
      pluginName: 'AI VTuber Framework Lite',
      pluginDeveloper: 'AIVtuberFramework',
      authenticationToken: token,
    });
    if (superseded()) throw new Error('Соединение VTS заменено.');

    if (authResp?.authenticated) {
      this.authenticated = true;
      this.bus.emit('AVATAR_CONNECTED', undefined);
      this.bus.emit('LOG', {
        level: 'info',
        source: 'Avatar.VTS',
        message: '✓ VTube Studio успешно подключена и авторизована! LipSync активен.',
      });
    } else {
      await this.storage?.setToken('');
      throw Object.assign(new Error(`Авторизация отклонена: ${authResp?.reason ?? 'токен отозван'}`), { authStage: true });
    }
  }

  setLipSync(value: number) {
    if (!this.isConnected) return;
    const clamped = Math.max(0, Math.min(1, value));
    this.sendSilent('InjectParameterDataRequest', {
      parameterValues: [
        { id: 'MouthOpen', value: clamped, weight: 1.0 },
      ],
    });
  }

  setIdle(_enabled: boolean) {}

  private sendSilent(messageType: string, data: object) {
    if (this.socket?.readyState === WebSocket.OPEN && this.authenticated) {
      try {
        this.socket.send(JSON.stringify({
          apiName: 'VTubeStudioPublicAPI',
          apiVersion: '1.0',
          requestID: crypto.randomUUID(),
          messageType,
          data,
        }));
      } catch {
        // ignore
      }
    }
  }
}
