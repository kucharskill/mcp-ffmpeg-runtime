import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, copyFile, chmod, writeFile, readFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
async function until(read) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(10);
  }
  throw Error("Fixture did not settle in time.");
}
const dead = (pid) => {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === "ESRCH") return true; throw error; }
};
const started = (file) => until(async () => {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
});
test("SDK discovery and operations share CLI definitions and one version without nested subprocesses; cancellation and EOF reap native children", async () => {
  await mkdir(".tmp", { recursive: true });
  const dir = await mkdtemp(resolve(".tmp", "mcp-direct-"));
  const binary = join(dir, process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  await copyFile(process.execPath, binary);
  await chmod(binary, 0o700);
  const encoder = join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  await copyFile(process.execPath, encoder);
  await chmod(encoder, 0o700);
  const native = join(dir, "native.cjs"), guard = join(dir, "guard.mjs");
  await writeFile(native, `const fs=require('node:fs');const args=process.argv.slice(2);if(args[0]==='--fixture-wait'){fs.writeFileSync(args[1],JSON.stringify({pid:process.pid,parent:process.ppid}));setInterval(()=>{},1000);}else console.log(JSON.stringify({args,parent:process.ppid}));`);
  await writeFile(guard, `import cp from 'node:child_process';import{promisify}from'node:util';import{syncBuiltinESMExports}from'node:module';const original=cp.execFile;cp.execFile=(command,args,options,callback)=>{if(!/(?:^|[/\\\\])ff(?:mpeg|probe)(?:\\.exe)?$/i.test(command))throw Error('Nested subprocess forbidden: '+command);return original(process.execPath,[${JSON.stringify(native)},...args],options,callback);};cp.execFile[promisify.custom]=(command,args,options)=>new Promise((resolve,reject)=>cp.execFile(command,args,options,(error,stdout,stderr)=>error?reject(error):resolve({stdout,stderr})));cp.spawn=cp.execFileSync=()=>{throw Error('Nested subprocess forbidden');};globalThis.fetch=()=>{throw Error('Network forbidden');};syncBuiltinESMExports();`);
  const env = { ...process.env, PATH: dir, FFMPEG_PREFERRED_RUNTIME: "local", FFMPEG_OFFLINE: "true", NODE_OPTIONS: `--import=${pathToFileURL(guard).href}` };
  const cli = resolve("cli.js");
  const manifest = JSON.parse(execFileSync(process.execPath, [cli, "--tool-manifest"], {env, encoding:"utf8"}));
  const client = new Client({ name: "same-version-fixture", version: "1" });
  const transport = new StdioClientTransport({command:process.execPath,args:[cli,"mcp"],env});
  try {
    await client.connect(transport);
    assert.deepEqual((await client.listTools()).tools, manifest.tools);
    assert.equal(client.getServerVersion().version, manifest.serverInfo.version);
    const args = ["-version"];
    const cliResult = JSON.parse(execFileSync(process.execPath,[cli,"--execute-tool"],{env,encoding:"utf8",input:JSON.stringify({protocol:1,name:"ffprobe",arguments:{args}})}));
    const result = await client.callTool({name:"ffprobe",arguments:{args}});
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(JSON.parse(result.structuredContent.stdout).parent, transport.pid);
    assert.deepEqual(JSON.parse(result.structuredContent.stdout).args, JSON.parse(cliResult.structuredContent.stdout).args);
    for (const [name, extra] of [
      ["extract_audio", {}],
      ["convert_media", {}],
      ["trim_media", {startSeconds:0,durationSeconds:1}],
      ["extract_frame", {timeSeconds:0}],
    ]) {
      const input={file:"input.mp4",output:"output.mp4",...extra};
      const listed=manifest.tools.find(tool=>tool.name===name).inputSchema;
      for (const field of ["overwrite", "codec", "streamCopy"])
        assert.ok(!listed.required.includes(field),`${name}.${field}`);
      const value=await client.callTool({name,arguments:input});
      assert.equal(value.isError,undefined,JSON.stringify(value));
      const nativeArgs=JSON.parse(value.structuredContent.stdout).args;
      assert.ok(nativeArgs.includes("-n"),name);
      assert.ok(!nativeArgs.includes("-y"),name);
      if(name==="extract_audio")assert.equal(nativeArgs[nativeArgs.indexOf("-c:a")+1],"copy");
      if(name==="trim_media")assert.ok(!nativeArgs.includes("-c"));
      const worker=JSON.parse(execFileSync(process.execPath,[cli,"--execute-tool"],{env,encoding:"utf8",input:JSON.stringify({protocol:1,name,arguments:input})}));
      assert.equal(worker.isError,undefined,JSON.stringify(worker));
      assert.deepEqual(JSON.parse(worker.structuredContent.stdout).args,nativeArgs);
    }
    const invalid=await client.callTool({name:"extract_audio",arguments:{file:"input.mp4",output:"output.m4a",overwrite:"false"}});
    assert.equal(invalid.isError,true);
    const marker=join(dir,"cancelled.json"), controller=new AbortController();
    const cancelled=assert.rejects(client.callTool({name:"ffprobe",arguments:{args:["--fixture-wait",marker]}},{signal:controller.signal}));
    const child=await started(marker);
    assert.equal(child.parent,transport.pid);
    controller.abort(); await cancelled;
    await until(()=>dead(child.pid));
    assert.deepEqual((await client.listTools()).tools,manifest.tools);
  } finally { await client.close(); }
  const server=spawn(process.execPath,[cli,"mcp"],{env,stdio:["pipe","pipe","pipe"],windowsHide:true});
  const exited=once(server,"exit");
  const replies=[];let buffer="";
  server.stdout.on("data",chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf("\n"))>=0){replies.push(JSON.parse(buffer.slice(0,end)));buffer=buffer.slice(end+1);}});
  const send=message=>server.stdin.write(JSON.stringify({jsonrpc:"2.0",...message})+"\n");
  try {
    send({id:1,method:"ping"});
    await until(()=>replies.find(r=>r.id===1));
    send({id:2,method:"initialize",params:{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"legacy-eof",version:"1"}}});
    await until(()=>replies.find(r=>r.id===2)?.result);
    send({method:"notifications/initialized"});
    const marker=join(dir,"closed.json");
    send({id:3,method:"tools/call",params:{name:"ffprobe",arguments:{args:["--fixture-wait",marker]}}});
    const child=await started(marker);
    assert.equal(child.parent,server.pid);
    server.stdin.end();
    await until(()=>dead(child.pid));
    await Promise.race([exited,delay(5000,undefined,{ref:false}).then(()=>{throw Error("Server did not exit after EOF");})]);
  } finally {
    if(server.exitCode===null && server.signalCode===null)server.kill();
    await exited;
    await rm(dir,{recursive:true,force:true});
  }
});
