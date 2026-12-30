import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolRequestSchema, ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { cadMaterials } from "../dist/cad/materials.js";
const decision = {question:"Which faces should be smooth?",options:["All upper faces","Only the highest face"],consequence:"Surface appearance and print time"};
test("MCP form supports a pick, a write-in that wins over a pick, decline and cancel", async t => {
  const server = new Server({name:"designer",version:"1"},{capabilities:{tools:{}}});
  const client = new Client({name:"form",version:"1"},{capabilities:{elicitation:{form:{}}}});
  const [a,b] = InMemoryTransport.createLinkedPair();
  t.after(async()=>{await client.close();await server.close()});
  server.setRequestHandler(CallToolRequestSchema,async ({params})=>({
    content: [], structuredContent:await cadMaterials(params.arguments,server)
  }));
  let response;
  client.setRequestHandler(ElicitRequestSchema, async ({params})=>{
    assert.equal(params.message,decision.question);
    assert.deepEqual(params.requestedSchema.properties.choice.enum,decision.options);
    return response;
  });
  await Promise.all([server.connect(a),client.connect(b)]);
  const reply=async r=>{
    response=r;
    return (await client.callTool({name:"cad_materials",arguments:{decision}})).structuredContent;
  };
  const choice=decision.options[1];
  assert.equal((await reply({action:"accept",content:{choice}})).answer,choice);
  assert.equal((await reply({action:"accept",content:{choice,text:"Just the front"}})).answer,"Just the front");
  for(const action of ["decline","cancel"])assert.equal((await reply({action})).status,action);
});
test("Headless passes persist the same choices without opening an interactive prompt", async()=>{
  for (const delivery of ["project",undefined]){
    const out=await cadMaterials({decision:{...decision,delivery}},{getClientCapabilities:()=>({elicitation:{url:{}}})});
    assert.equal(out.status,"needs_input");assert.deepEqual(out.ask.options,decision.options);
  }
  for(const options of [["One"],["One"," one "],["One",""]])
    await assert.rejects(cadMaterials({decision:{...decision,options}}));
});
