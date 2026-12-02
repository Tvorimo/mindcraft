// In-memory transport: no listening socket, Minecraft server, or agent process.
import { EventEmitter } from 'node:events';

let currentServer;
export class Server {
    constructor() { currentServer = this; }
    on(event, handler) { if (event === 'connection') this.connection = handler; }
    emit() {}
    close(callback) { callback?.(); }
    connect(client = null) {
        const handlers = new Map();
        const socket = {
            on: (event, handler) => handlers.set(event, handler),
            emit(event, ...args) { client?.receive(event, ...args); },
            dispatch(event, ...args) { return handlers.get(event)?.(...args); },
            request(event, ...args) {
                return new Promise((resolve, reject) => {
                    try {
                        const result = handlers.get(event)(...args, resolve);
                        Promise.resolve(result).catch(reject);
                    } catch (error) { reject(error); }
                });
            },
        };
        this.connection(socket);
        return socket;
    }
}

export function io() {
    const client = new EventEmitter();
    client.receive = (event, ...args) => EventEmitter.prototype.emit.call(client, event, ...args);
    client.emit = (event, ...args) => {
        const callback = typeof args.at(-1) === 'function' ? args.pop() : null;
        const cloned = JSON.parse(JSON.stringify(args));
        if (callback) cloned.push(value => callback(JSON.parse(JSON.stringify(value))));
        client.peer.dispatch(event, ...cloned);
        return true;
    };
    client.timeout = () => client;
    client.emitWithAck = (event, ...args) => new Promise(resolve => client.emit(event, ...args, resolve));
    client.disconnect = () => { client.peer?.dispatch('disconnect'); client.receive('disconnect'); };
    queueMicrotask(() => {
        client.peer = currentServer.connect(client);
        client.receive('connect');
    });
    return client;
}

export default {
    createServer() {
        const server = new EventEmitter();
        server.listen = (_port, _host, callback) => { queueMicrotask(() => server.emit('listening')); callback(); };
        server.address = () => ({ port: 0 });
        return server;
    },
};
