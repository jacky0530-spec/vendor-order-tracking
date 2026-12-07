
import postgres from "npm:postgres@3.4.3";

// Verified LINE messages are durably stored through direct Postgres before HTTP 200.
// This path deliberately bypasses PostgREST (currently returning PGRST303).
const dbConnection = Deno.env.get("SUPABASE_DB_URL") ?? "";
const orderInbox = dbConnection
  ? postgres(dbConnection,{max:2,prepare:false,connect_timeout:6,idle_timeout:12})
  : null;
function inboxKey(event:any):string {
  if(event?.type==="message"&&event?.message?.type==="text")
    return "message:"+String(event.message.id??"");
  if(event?.type==="unsend")return "unsend:"+String(event?.unsend?.messageId??"");
  return "";
}
async function persistInbox(events:any[]) {
  if(!orderInbox)throw new Error("direct_database_not_configured");
  const eligible=events.filter(e=>inboxKey(e));
  if(!eligible.length)return;
  await orderInbox.begin(async(tx:any)=>{
    for(const ev of eligible){
      const key=inboxKey(ev);
      if(!/^(?:message|unsend):[0-9]{10,40}$/.test(key))
        throw new Error("invalid_line_message_id");
      const ts=Number(ev.timestamp||Date.now());
      const sourceId=String(ev?.source?.groupId??ev?.source?.roomId??ev?.source?.userId??"");
      await tx`
        insert into private.line_order_inbox
          (message_id,event_type,event_payload,source_id,event_timestamp,status)
        values(${key},${ev.type},${tx.json(ev)},${sourceId},to_timestamp(${ts}/1000.0),'queued')
        on conflict(message_id) do nothing
      `;
    }
  });
}
async function claimInbox(key:string) {
  if(!orderInbox)return false;
  const rows=await orderInbox`
    update private.line_order_inbox
    set status='processing',attempts=attempts+1,last_attempt_at=now(),
        lease_expires_at=now()+interval '2 minutes',updated_at=now()
    where message_id=${key}
      and (status='queued' and (retry_after is null or retry_after<=now())
        or status='processing' and lease_expires_at<now())
    returning message_id
  `;
  return rows.length===1;
}
async function settleInbox(key:string,ok:boolean,reason="") {
  if(!orderInbox)return;
  await orderInbox`
    update private.line_order_inbox
    set status=${ok?"processed":"queued"},
        last_error=${ok?null:String(reason).slice(0,300)},
        processed_at=case when ${ok} then now() else processed_at end,
        retry_after=case when ${ok} then null else now()+interval '90 seconds' end,
        lease_expires_at=null,updated_at=now()
    where message_id=${key}
  `;
}
async function checkStoredBlocks(event:any){
  if(!orderInbox)return false;
  const blocks=splitOrderBlocks(String(event?.message?.text??""));
  for(let i=0;i<Math.max(1,blocks.length);i++){
    const id=String(event?.message?.id??"")+(blocks.length>1?":"+String(i+1):"");
    const rows=await orderInbox`
      select parse_status from public.line_events where line_message_id=${id} limit 1
    `;
    if(!rows.length || !["parsed","needs_review","ignored","duplicate"].includes(String(rows[0].parse_status)))
      return false;
  }
  return true;
}
async function restIsHealthy(base:string,serviceRole:string){
  try{await apiJson(base,serviceRole,"app_settings?select=key&limit=1");return true;}
  catch(e){console.error("LINE order API unavailable (inbox retains events)",String(e).slice(0,280));return false;}
}
const QUEUE_RECEIPT="⚠️ 訂單訊息已安全暫存；系統資料服務暫時異常，恢復後將補處理。請保留原訊息，不必重複貼單。";

const encoder=new TextEncoder();
const json=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});

async function verifySignature(body:string,signature:string,secret:string){
  const key=await crypto.subtle.importKey("raw",encoder.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const signed=new Uint8Array(await crypto.subtle.sign("HMAC",key,encoder.encode(body)));
  const expected=btoa(String.fromCharCode(...signed));
  if(expected.length!==signature.length)return false;
  let diff=0;for(let i=0;i<expected.length;i++)diff|=expected.charCodeAt(i)^signature.charCodeAt(i);
  return diff===0;
}

function normalize(value=""){return value.normalize("NFKC").replace(/\r/g,"").replace(/[：﹕]/g,":").trim()}
function splitOrderBlocks(raw:string){
  const lines=normalize(raw).split("\n"),blocks:string[]=[];let cur:string[]=[];
  for(const line of lines){if(!line.trim()&&!cur.length)continue;cur.push(line);if(/^\s*運費\s*:/u.test(line)){const b=cur.join("\n").trim();if(b)blocks.push(b);cur=[]}}
  const tail=cur.join("\n").trim();if(tail)blocks.push(tail);return blocks;
}

async function replyLine(replyToken:string,text:string){
  const token=Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN")??"";
  if(!replyToken||!token||!text)return;
  const r=await fetch("https://api.line.me/v2/bot/message/reply",{method:"POST",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify({replyToken,messages:[{type:"text",text:text.slice(0,4900)}]})});
  if(!r.ok)console.error("LINE reply failed",r.status,await r.text());
}

function resultText(results:any[]){
  const lines:string[]=[];
  for(const x of results){
    if(x?.status==="created"){
      lines.push(`✅ 已建立 ${x.order_no??"訂單"}${x.vendor?`\n廠商：${x.vendor}`:""}${x.deadline?`\n最晚交期：${x.deadline}`:""}`);
    }else if(x?.status==="duplicate"&&x?.reason==="semantic_duplicate"){
      lines.push(`⚠️ 重複訂單，未再次建立${x.order_no?`\n原訂單：${x.order_no}`:""}${x.vendor?`\n廠商：${x.vendor}`:""}`);
    }else if(x?.status==="needs_review"&&x?.reason==="missing_items"){
      lines.push("⚠️ 訂單未建立：未辨識到商品編號，請查看管理者 LINE 異常。");
    }else if(x?.status==="error"){
      lines.push("⚠️ 訂單處理失敗，請查看管理者 LINE 異常。");
    }
  }
  return lines.join("\n\n");
}

function apiHeaders(serviceRole:string,extra:Record<string,string>={}){
  return {apikey:serviceRole,authorization:`Bearer ${serviceRole}`,"content-type":"application/json",...extra};
}

async function apiJson(base:string,serviceRole:string,path:string,options:RequestInit={}){
  const r=await fetch(`${base}/rest/v1/${path}`,{...options,headers:{...apiHeaders(serviceRole),...((options.headers as Record<string,string>)||{})}});
  const t=await r.text();
  if(!r.ok)throw new Error(`REST ${r.status}: ${t.slice(0,400)}`);
  return t?JSON.parse(t):null;
}

async function processUnsend(event:any,base:string,serviceRole:string){
  const messageId=String(event?.unsend?.messageId??"").trim();
  if(!messageId)return {messageId:"",matched:0,recycled:0,protected:0};
  const filter=encodeURIComponent(`(line_message_id.eq.${messageId},line_message_id.like.${messageId}:*)`);
  const lineEvents=await apiJson(base,serviceRole,`line_events?select=id,line_message_id,created_order_id,parsed_payload,parse_status,parse_error&or=${filter}`);
  if(!Array.isArray(lineEvents)||!lineEvents.length){
    console.log("LINE unsend: no matching line_event",messageId);
    return {messageId,matched:0,recycled:0,protected:0};
  }

  const orderIds=[...new Set(lineEvents.map((x:any)=>x.created_order_id).filter(Boolean))];
  const shippedOrders=new Set<string>();
  if(orderIds.length){
    const ids=orderIds.join(",");
    const shipments=await apiJson(base,serviceRole,`order_item_shipments?select=order_id&order_id=in.(${ids})`);
    for(const s of shipments||[])if(s?.order_id)shippedOrders.add(String(s.order_id));
  }

  let recycled=0,protectedCount=0;
  const now=new Date().toISOString();
  for(const le of lineEvents){
    const orderId=le.created_order_id?String(le.created_order_id):"";
    let action="history_only";
    if(orderId){
      if(shippedOrders.has(orderId)){
        protectedCount++;
        action="kept_shipping_exists";
      }else{
        await apiJson(base,serviceRole,`orders?id=eq.${encodeURIComponent(orderId)}&deleted_at=is.null`,{
          method:"PATCH",
          headers:{Prefer:"return=minimal"},
          body:JSON.stringify({deleted_at:now,deleted_by:null,deleted_reason:"LINE 訊息已收回，自動移至回收桶"})
        });
        recycled++;
        action="moved_to_recycle_bin";
      }
    }
    const payload={...(le.parsed_payload||{}),line_unsent:true,line_unsent_at:now,line_unsend_action:action,line_unsend_message_id:messageId};
    const note=action==="moved_to_recycle_bin"?"LINE訊息已收回：訂單已自動移至回收桶":action==="kept_shipping_exists"?"LINE訊息已收回：已有出貨紀錄，訂單保留":"LINE訊息已收回：未建立訂單";
    await apiJson(base,serviceRole,`line_events?id=eq.${encodeURIComponent(le.id)}`,{
      method:"PATCH",
      headers:{Prefer:"return=minimal"},
      body:JSON.stringify({parsed_payload:payload,parse_error:note})
    });
  }
  console.log("LINE unsend processed",{messageId,matched:lineEvents.length,recycled,protected:protectedCount});
  return {messageId,matched:lineEvents.length,recycled,protected:protectedCount};
}

Deno.serve(async(req)=>{
  if(req.method!=="POST")return json({ok:false,error:"method_not_allowed"},405);
  const secret=Deno.env.get("LINE_CHANNEL_SECRET")??"";
  if(!secret)return json({ok:false,error:"line_secret_missing"},503);
  const raw=await req.text();
  const sig=req.headers.get("x-line-signature")??"";
  if(!sig||!(await verifySignature(raw,sig,secret)))return json({ok:false,error:"invalid_signature"},401);
  let payload:any;try{payload=JSON.parse(raw)}catch{return json({ok:false,error:"invalid_json"},400)}
  const events=Array.isArray(payload?.events)?payload.events:[];
  if(events.length===0){console.log("LINE verify OK");return json({ok:true,verify:true});}


  const base=Deno.env.get("SUPABASE_URL")??"";
  const serviceRole=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
  const unsendEvents=events.filter((e:any)=>e?.type==="unsend");
  const messageEvents=events.filter((e:any)=>e?.type==="message"&&e?.message?.type==="text");
  const inboxEvents=[...unsendEvents,...messageEvents];

  // Never acknowledge a verified LINE order unless it is durably persisted.
  // On failure return HTTP 503 so LINE can redeliver (enable redelivery in LINE console).
  try {
    await persistInbox(inboxEvents);
  }catch(e){
    console.error("LINE durable inbox failed; returning 503 to prevent silent loss",String(e));
    return json({ok:false,error:"line_inbox_unavailable"},503);
  }
  if(!base||!serviceRole){
    console.error("LINE worker config missing; verified events saved",{
      hasUrl:Boolean(base),hasServiceRole:Boolean(serviceRole)
    });
    return json({ok:true,accepted:true,durably_queued:true,worker_dispatched:false});
  }

  const task=(async()=>{
    const healthy=await restIsHealthy(base,serviceRole);
    if(!healthy){
      for(const ev of messageEvents) {
        try{await replyLine(String(ev.replyToken??""),QUEUE_RECEIPT)}
        catch(e){console.error("LINE queue receipt failed",String(e));}
      }
      return;
    }
    for(const ev of unsendEvents){
      const key=inboxKey(ev);
      try{
        if(!await claimInbox(key))continue;
        await processUnsend(ev,base,serviceRole);
        await settleInbox(key,true);
      }catch(e){
        console.error("LINE unsend processing delayed",String(e));
        try{await settleInbox(key,false,"unsend_retry_required")}catch(err){console.error(String(err))}
      }
    }
    for(const ev of messageEvents){
      const key=inboxKey(ev);
      try{
        if(!await claimInbox(key))continue;
        const workerPayload={...payload,events:[ev]};
        const r=await fetch(`${base}/functions/v1/line-worker`,{
          method:"POST",
          headers:{"content-type":"application/json","authorization":`Bearer ${serviceRole}`},
          body:JSON.stringify(workerPayload)
        });
        const raw=await r.text();
        if(!r.ok)throw new Error("worker_http_"+r.status);
        let data:any;try{data=JSON.parse(raw)}catch{throw new Error("worker_invalid_json")}
        const items=Array.isArray(data?.results)?data.results:[];
        const expected=Math.max(1,splitOrderBlocks(String(ev.message?.text??"")).length);
        if(items.length<expected||items.some((x:any)=>x?.status==="error"))
          throw new Error("worker_results_incomplete_or_error");
        if(!await checkStoredBlocks(ev))throw new Error("order_blocks_not_fully_persisted");
        await settleInbox(key,true);
        const feedback=resultText(items);
        if(feedback)await replyLine(String(ev.replyToken??""),feedback);
      }catch(e){
        console.error("LINE order safely queued for retry",String(e).slice(0,240));
        try{await settleInbox(key,false,String(e))}catch(err){console.error("inbox_settle_failed",String(err))}
        try{await replyLine(String(ev.replyToken??""),QUEUE_RECEIPT)}
        catch(err){console.error("LINE queue receipt failed",String(err))}
      }
    }
  })();
  (globalThis as any).EdgeRuntime.waitUntil(task);
  return json({ok:true,accepted:true,durably_queued:true});

});