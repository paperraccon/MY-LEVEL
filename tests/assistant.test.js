"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {createAssistantService,summarizePage,responseText,MAX_MESSAGE_LENGTH}=require("../assistant");

const configured={
  OPENAI_API_KEY:"test-openai-key",
  OPENAI_MODEL:"test-model",
  NOTION_API_KEY:"test-notion-key",
  NOTION_DAILY_DATA_SOURCE_ID:"435a3aba-e59d-81ec-9ed4-000bfe9ff2ce",
  NOTION_WEEKLY_DATA_SOURCE_ID:"435a3aba-e59d-8186-b02d-000b78a7c658"
};

test("Notion summaries keep only explicitly allowed properties",()=>{
  const result=summarizePage({properties:{
    "Запись":{type:"title",title:[{plain_text:"День"}]},
    "Заметка":{type:"rich_text",rich_text:[{plain_text:"Короткая заметка"}]},
    "Секрет":{type:"rich_text",rich_text:[{plain_text:"Не передавать"}]}
  }},["Запись","Заметка"]);
  assert.deepEqual(result,{"Запись":"День","Заметка":"Короткая заметка"});
});

test("Responses API output text is extracted safely",()=>{
  assert.equal(responseText({output_text:" Готово "}),"Готово");
  assert.equal(responseText({output:[{content:[{type:"output_text",text:"Ответ"}]}]}),"Ответ");
  assert.equal(responseText({output:[]}),"");
});

test("assistant fails closed when credentials are missing without network calls",async()=>{
  let calls=0;
  const service=createAssistantService({env:{},fetchImpl:async()=>{calls++;throw new Error("should not run")}});
  const result=await service.ask({user:{role:"owner"},message:"Привет",context:{}});
  assert.equal(result.status,503);
  assert.ok(result.body.missing.includes("OPENAI_API_KEY"));
  assert.equal(calls,0);
});

test("assistant denies members before reading Notion or calling OpenAI",async()=>{
  let calls=0;
  const service=createAssistantService({env:configured,fetchImpl:async()=>{calls++;throw new Error("should not run")}});
  const result=await service.ask({user:{role:"member"},message:"Привет",context:{}});
  assert.equal(result.status,403);
  assert.equal(calls,0);
});

test("owner receives read-only answer with scoped Notion context",async()=>{
  const requests=[];
  const fetchImpl=async(url,options)=>{
    requests.push({url,options});
    if(String(url).includes("/data_sources/")){
      return {ok:true,status:200,json:async()=>({results:[{properties:{
        "Запись":{type:"title",title:[{plain_text:"Сегодня"}]},
        "Заметка":{type:"rich_text",rich_text:[{plain_text:"Факт из дневника"}]},
        "Секрет":{type:"rich_text",rich_text:[{plain_text:"не передавать"}]}
      }}]})};
    }
    return {ok:true,status:200,json:async()=>({output_text:"Краткий ответ"})};
  };
  const service=createAssistantService({env:configured,fetchImpl});
  const result=await service.ask({user:{role:"owner"},message:"Подведи итог",context:{goals:[{title:"Цель"}]}});
  assert.equal(result.status,200);
  assert.equal(result.body.answer,"Краткий ответ");
  assert.deepEqual(result.body.sources,{website:true,notion:true});
  assert.equal(result.body.syncMode,"read-only");
  assert.equal(requests.length,3);
  assert.ok(requests[0].url.includes("/data_sources/435a3aba-e59d-81ec-9ed4-000bfe9ff2ce/query"));
  assert.equal(requests[0].options.headers["Notion-Version"],"2026-03-11");
  const openai=JSON.parse(requests[2].options.body);
  assert.equal(openai.model,"test-model");
  assert.ok(openai.input.includes("Факт из дневника"));
  assert.ok(!openai.input.includes("не передавать"));
});

test("assistant rejects empty or oversized messages",async()=>{
  const service=createAssistantService({env:configured,fetchImpl:async()=>{throw new Error("should not run")}});
  assert.equal((await service.ask({user:{role:"owner"},message:"  "})).status,400);
  assert.equal((await service.ask({user:{role:"owner"},message:"x".repeat(MAX_MESSAGE_LENGTH+1)})).status,400);
});
