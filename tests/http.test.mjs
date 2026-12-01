import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { request } from "../modules/catalog.js";
import { download } from "../modules/runtime.js";

async function fixture(handler) {
  const server=createServer(handler);
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  return {url:`http://127.0.0.1:${server.address().port}`,close:()=>new Promise(resolve=>server.close(resolve))};
}

test("metadata GET retries 618 with a fresh provider redirect, stops after three attempts and preserves permanent failures", async () => {
  const provider=[], exhausted=[];let permanent=0;
  const server=await fixture((req,res)=>{
    const url=new URL(req.url,"http://fixture");
    if(url.pathname==="/provider") {
      provider.push(req.url);
      res.writeHead(302,{Location:provider.length===1 ? "/expired" : "/fresh"}).end();
    } else if(url.pathname==="/fresh") res.end("checksums");
    else if(url.pathname==="/permanent") {permanent++;res.writeHead(403).end("forbidden");}
    else {if(url.pathname==="/exhausted")exhausted.push(req.url);res.writeHead(618).end("expired redirect");}
  });
  try {
    const response=await request(server.url+"/provider");
    assert.equal(await response.text(),"checksums");
    assert.equal(provider.length,2);
    assert.equal(provider[0],"/provider");
    assert.ok(new URL(provider[1],server.url).searchParams.get("_ffmpeg_retry"));
    await assert.rejects(request(server.url+"/exhausted"),/failed \(618\)/);
    assert.equal(exhausted.length,3);
    assert.equal(new Set(exhausted).size,3);
    await assert.rejects(request(server.url+"/permanent"),/failed \(403\)/);
    assert.equal(permanent,1);
  } finally {await server.close();}
});

test("binary GET retries 618 before streaming, keeps SHA-256 verification and supports cancellation during backoff", async () => {
  await mkdir(".tmp",{recursive:true});
  const dir=await mkdtemp(resolve(".tmp","http-retry-"));
  const data=Buffer.from("verified fixture archive");
  let attempts=0,cancelled=0;
  const controller=new AbortController();
  const server=await fixture((req,res)=>{
    if(req.url.startsWith("/cancel")) {
      cancelled++;res.writeHead(618).end("expired");
      setTimeout(()=>controller.abort(),25);
    } else if(++attempts===1)res.writeHead(618).end("expired");
    else res.end(data);
  });
  const archive={url:server.url+"/runtime.zip",sha256:createHash("sha256").update(data).digest("hex")};
  try {
    const file=join(dir,"runtime.zip");
    await download(archive,file);
    assert.equal(attempts,2);
    assert.deepEqual(await readFile(file),data);
    await assert.rejects(download({...archive,sha256:"0".repeat(64)},join(dir,"bad.zip")), /SHA-256 mismatch/);
    assert.equal(attempts,3);
    await assert.rejects(request(server.url+"/cancel",fetch,controller.signal),/abort/i);
    assert.equal(cancelled,1);
  } finally {await server.close();await rm(dir,{recursive:true,force:true});}
});
