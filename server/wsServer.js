import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Encode a UTF-8 string or Buffer into a single RFC 6455 WebSocket frame.
 */
function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payloadBuf]);
}

/**
 * Minimal, RFC 6455 compliant WebSocket connection wrapper around a net.Socket.
 */
export class WSConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.fragments = [];
    this.fragmentOpcode = null;
    this.isAlive = true;

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => this.#handleClose(1006, ''));
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this.#handleClose(1006, err.message);
    });
  }

  #safeWrite(buf) {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return;
    try {
      this.socket.write(buf);
    } catch (err) {
      this.#handleClose(1006, err.message);
    }
  }

  send(text) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.from(String(text), 'utf8');
    this.#safeWrite(encodeFrame(0x1, payload));
  }

  sendJSON(obj) {
    this.send(JSON.stringify(obj));
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    this.#safeWrite(encodeFrame(0x9, Buffer.alloc(0)));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    if (!this.socket.destroyed) {
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.socket.end(encodeFrame(0x8, payload));
      } catch {
        this.socket.destroy();
      }
    }
    this.emit('close', code, reason);
  }

  #handleClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, reason);
  }

  #onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > 16n * 1024n * 1024n) {
          this.close(1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalLen) return;

      const maskKey = masked ? this.buffer.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(
        this.buffer.subarray(offset + maskLen, totalLen)
      );
      this.buffer = this.buffer.subarray(totalLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.close(code, reason);
        return;
      }

      if (opcode === 0x9) {
        this.#safeWrite(encodeFrame(0xA, payload));
        continue;
      }

      if (opcode === 0xA) {
        this.isAlive = true;
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) {
            this.emit('message', payload.toString('utf8'));
          } else {
            this.emit('message', payload);
          }
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
        }
      } else if (opcode === 0x0 && this.fragmentOpcode !== null) {
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const origOpcode = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = null;
          this.emit('message', origOpcode === 0x1 ? full.toString('utf8') : full);
        }
      }
    }
  }
}

/**
 * Attach WebSocket upgrade handling to an existing Node http.Server.
 */
export function attachWebSocketServer(httpServer, onConnection) {
  const clients = new Set();

  httpServer.on('upgrade', (req, socket) => {
    const upgradeHeader = (req.headers.upgrade || '').toLowerCase();
    const key = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n');

    socket.write(headers);
    socket.setNoDelay(true);

    const ws = new WSConnection(socket);
    clients.add(ws);
    ws.on('error', () => {
      // Handled via close cleanup; prevents unhandled EventEmitter 'error' crash on ECONNRESET
    });
    ws.on('close', () => clients.delete(ws));
    onConnection(ws, req);
  });

  const heartbeat = setInterval(() => {
    for (const ws of clients) {
      if (!ws.isAlive) {
        ws.close(1001, 'Heartbeat timeout');
        clients.delete(ws);
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 25000);
  heartbeat.unref();

  return {
    clients,
    closeAll() {
      clearInterval(heartbeat);
      for (const ws of clients) {
        ws.close(1001, 'Server shutting down');
      }
      clients.clear();
    },
  };
}
