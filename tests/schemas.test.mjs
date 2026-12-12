import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { getToolManifest, tools } from "../modules/tools.js";

const required = {
  runtime_info: [],
  ffmpeg: ["args"],
  ffprobe: ["args"],
  probe_media: ["file"],
  extract_audio: ["file", "output"],
  convert_media: ["file", "output"],
  trim_media: ["file", "output", "startSeconds", "durationSeconds"],
  extract_frame: ["file", "output", "timeSeconds"],
};

test("public manifests require inputs only, preserve defaults and reject invalid or unknown arguments", async () => {
  const manifest = await getToolManifest();
  const cli = JSON.parse(execFileSync(process.execPath, ["cli.js", "--tool-manifest"], {encoding:"utf8"}));
  assert.deepEqual(cli, manifest);
  for (const {name, inputSchema} of manifest.tools) {
    assert.deepEqual(inputSchema.required ?? [], required[name], name);
    assert.equal(inputSchema.additionalProperties, false, name);
  }
  const defaults = {
    extract_audio: {overwrite:false,codec:"copy"},
    convert_media: {overwrite:false},
    trim_media: {overwrite:false,streamCopy:false},
    extract_frame: {overwrite:false},
  };
  for (const [name, values] of Object.entries(defaults)) {
    const input = {file:"input.mp4",output:"output.mp4",...(name==="trim_media" ? {startSeconds:0,durationSeconds:1} : {}),...(name==="extract_frame" ? {timeSeconds:0} : {})};
    const schema = manifest.tools.find(tool=>tool.name===name).inputSchema;
    assert.deepEqual(tools[name].schema.parse(input), {...input,...values});
    for (const [field,value] of Object.entries(values)) {
      assert.equal(schema.properties[field].default,value);
      assert.equal(tools[name].schema.safeParse({...input,[field]:null}).success,false);
    }
    assert.equal(tools[name].schema.safeParse({...input,unexpected:true}).success,false);
    assert.equal(tools[name].schema.safeParse({...input,overwrite:"false"}).success,false);
    const {file,...missingFile}=input;
    assert.equal(tools[name].schema.safeParse(missingFile).success,false);
  }
});
