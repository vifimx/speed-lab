"use strict";

class MeasurementSocket {
  constructor(path) {
    const url = new URL("/measure/"+path,location.href);
    url.protocol = "wss:";
    this.socket = new WebSocket(url);
    this.socket.binaryType = "arraybuffer";
    this.queue = [];
    this.waiter = null;
    this.failure = null;
    this.socket.onmessage = event => {
      if (this.waiter) this.waiter.resolve(event.data);
      else this.queue.push(event.data);
    };
    const fail = () => {
      this.failure = Error("WebSocket 连接中断");
      this.waiter?.reject(this.failure);
    };
    this.socket.onclose = this.socket.onerror = fail;
  }
  opened(signal) {
    if (this.socket.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve,reject)=>{
      const finish = (fn,value) => {
        this.socket.removeEventListener("open",open);
        this.socket.removeEventListener("close",fail);
        this.socket.removeEventListener("error",fail);
        signal.removeEventListener("abort",abort);
        fn(value);
      };
      const open = () => finish(resolve);
      const fail = () => finish(reject,Error("WebSocket 握手失败"));
      const abort = () => finish(reject,signal.reason);
      this.socket.addEventListener("open",open,{once:true});
      this.socket.addEventListener("close",fail,{once:true});
      this.socket.addEventListener("error",fail,{once:true});
      signal.addEventListener("abort",abort,{once:true});
      if (signal.aborted) abort();
    });
  }
  read(signal) {
    signal.throwIfAborted();
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve,reject)=>{
      const finish = (fn,value) => {
        signal.removeEventListener("abort",abort);
        this.waiter = null;
        fn(value);
      };
      const abort = () => finish(reject,signal.reason);
      this.waiter = {resolve:value=>finish(resolve,value),reject:error=>finish(reject,error)};
      signal.addEventListener("abort",abort,{once:true});
    });
  }
  send(data) { this.socket.send(data); }
  close() { this.socket.close(); }
}

async function negotiate(preferred, signal) {
  if (preferred==="ws") return "ws";
  const accepted=preferred==="auto"?["h2","http/1.1"]:[preferred];
  let actual = "";
  for (let attempt=0;attempt<7;attempt++) {
    try {
      const response = await request("transport?prefer="+preferred+"&id="+attempt,
        {signal:AbortSignal.any([signal,AbortSignal.timeout(3500)])});
      await response.arrayBuffer();
      actual = response.headers.get("X-Speed-Protocol");
      if (accepted.includes(actual)) return actual;
    } catch(e) {
      signal.throwIfAborted();
      if (e.message==="HTTP 403") throw Error("访问会话已过期，请刷新后登录。");
    }
    await wait(420,signal);
  }
  const target=preferred==="auto"?"HTTP/2 或 HTTP/1.1":preferred==="h2"?"HTTP/2":"HTTP/3";
  const names={h2:"HTTP/2",h3:"HTTP/3","http/1.1":"HTTP/1.1"};
  throw Error(actual
    ? "需要 "+target+"，浏览器当前使用 "+(names[actual]||actual)+"。本轮未开始传输数据。"
    : "未能确认 "+target+"，本轮未开始传输数据。");
}

async function socketChunk(ws, phase, size, payload, progress, signal) {
  ws.send(phase+":"+size);
  if (phase==="up") {
    for (let pos=0;pos<size;pos+=65536) {
      while (ws.socket.bufferedAmount>1024*1024) await wait(15,signal);
      signal.throwIfAborted();
      ws.send(payload.subarray(pos,Math.min(pos+65536,size)));
    }
    if (await ws.read(signal)!=="done") throw Error("WebSocket 上传未确认");
    progress(size);
    return;
  }
  for (;;) {
    const item=await ws.read(signal);
    if (item==="done") return;
    if (!(item instanceof ArrayBuffer)) throw Error("WebSocket 返回数据格式错误");
    progress(item.byteLength);
  }
}
