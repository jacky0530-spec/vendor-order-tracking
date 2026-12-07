
import postgres from "npm:postgres@3.4.3";

const dbUrl=Deno.env.get("SUPABASE_DB_URL")||"";
const db=dbUrl?postgres(dbUrl,{max:2,prepare:false,connect_timeout:6,idle_timeout:12}):null;
const BASE=Deno.env.get("SUPABASE_URL")||"";
const SERVICE=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")||"";
function json(data:unknown,status=200){return new Response(JSON.stringify(data),{
  status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}
});}
async function authorize(req:Request){
  if(!db)return false;
  const key=req.headers.get("x-cron-key")||"";
  if(key.length<60)return false;
  const rows=await db`select decrypted_secret from vault.decrypted_secrets where name='catalog_line_cron_token' limit 1`;
  const known=String(rows[0]?.decrypted_secret||"");
  if(known.length!==key.length)return false;
  let diff=0;for(let i=0;i<key.length;i++)diff|=key.charCodeAt(i)^known.charCodeAt(i);
  return diff===0;
}
async function restReady(){
  if(!BASE||!SERVICE)return false;
  try{
    const response=await fetch(BASE+"/rest/v1/app_settings?select=key&limit=1",{
      headers:{"apikey":SERVICE,"authorization":"Bearer "+SERVICE}
    });
    if(!response.ok){
      console.warn("LINE queue drain deferred: PostgREST HTTP",response.status);
      return false;
    }
    return true;
  }catch(e){console.warn("LINE queue drain deferred: REST unavailable",String(e));return false;}
}
function normalize(text=""){return text.normalize("NFKC").replace(/\r/g,"").replace(/[：﹕]/g,":").trim();}
function splitBlocks(text:string){
  const blocks:string[]=[];let cur:string[]=[];
  for(const line of normalize(text).split("\n")){
    if(!line.trim()&&!cur.length)continue;
    cur.push(line);
    if(/^\s*運費\s*:/u.test(line)){
      const b=cur.join("\n").trim();if(b)blocks.push(b);
      cur=[];
    }
  }
  const tail=cur.join("\n").trim();if(tail)blocks.push(tail);
  return blocks;
}
async function claim(id:string){
  if(!db)return false;
  const result=await db`
    update private.line_order_inbox
    set status='processing',attempts=attempts+1,
        last_attempt_at=now(),lease_expires_at=now()+interval '2 minutes',updated_at=now()
    where message_id=${id}
      and ((status='queued' and (retry_after is null or retry_after<=now()))
        or (status='processing' and lease_expires_at < now()))
    returning message_id
  `;
  return result.length===1;
}
async function settle(id:string,ok:boolean,error=""){
  if(!db)return;
  await db`
    update private.line_order_inbox
    set status=case when ${ok} then 'processed'
        when attempts>=8 then 'needs_review' else 'queued' end,
        last_error=${ok?null:String(error).slice(0,320)},
        lease_expires_at=null,
        retry_after=case when ${ok} then null else now()+interval '2 minutes' end,
        processed_at=case when ${ok} then now() else processed_at end,
        updated_at=now()
    where message_id=${id}
  `;
}
async function doneBlocks(ev:any):Promise<boolean>{
  if(!db)return false;
  const pieces=splitBlocks(String(ev?.message?.text||""));
  const base=String(ev?.message?.id||"");
  for(let i=0;i<Math.max(1,pieces.length);i++){
    const message=base+(pieces.length>1?":"+String(i+1):"");
    const found=await db`select parse_status from public.line_events where line_message_id=${message} limit 1`;
    if(!found.length||!["parsed","needs_review","ignored","duplicate"].includes(String(found[0].parse_status)))
      return false;
  }
  return true;
}
async function replayMessage(ev:any){
  if(!db)return;
  if(await doneBlocks(ev))return;
  const r=await fetch(BASE+"/functions/v1/line-worker",{
    method:"POST",
    headers:{"content-type":"application/json","authorization":"Bearer "+SERVICE},
    body:JSON.stringify({events:[ev]})
  });
  if(!r.ok)throw new Error("worker_http_"+r.status);
  const body=await r.json();
  const results=Array.isArray(body?.results)?body.results:[];
  const expected=Math.max(1,splitBlocks(String(ev?.message?.text||"")).length);
  if(results.length<expected||results.some((x:any)=>x?.status==="error"))
    throw new Error("worker_failed_or_partial");
  if(!await doneBlocks(ev))throw new Error("order_state_requires_review");
}
async function processUnsend(ev:any){
  if(!db)throw new Error("database_unavailable");
  const mid=String(ev?.unsend?.messageId||"");
  if(!/^[0-9]{10,40}$/.test(mid))throw new Error("invalid_unsend_id");
  const pattern=mid+":%";
  await db.begin(async(tx:any)=>{
    const list=await tx`
      select id,created_order_id,parsed_payload from public.line_events
      where line_message_id=${mid} or line_message_id like ${pattern}
      for update
    `;
    if(!list.length)throw new Error("unsend_original_not_yet_persisted");
    for(const line of list){
      let action="history_only";
      if(line.created_order_id){
        const shipped=await tx`select 1 from public.order_item_shipments where order_id=${line.created_order_id} limit 1`;
        if(shipped.length)action="kept_shipping_exists";
        else{
          await tx`
            update public.orders
            set deleted_at=coalesce(deleted_at,now()),deleted_by=null,
              deleted_reason=coalesce(deleted_reason,'LINE 訊息已收回，自動移至回收桶')
            where id=${line.created_order_id} and deleted_at is null
          `;
          action="moved_to_recycle_bin";
        }
      }
      const msg=action==="moved_to_recycle_bin"
        ?"LINE訊息已收回：訂單已自動移至回收桶"
        :action==="kept_shipping_exists"
         ?"LINE訊息已收回：已有出貨紀錄，訂單保留"
         :"LINE訊息已收回：未建立訂單";
      await tx`
        update public.line_events
        set parsed_payload=coalesce(parsed_payload,'{}'::jsonb)||${tx.json({
          line_unsent:true,
          line_unsend_action:action,
          line_unsend_message_id:mid
        })},
        parse_error=${msg}
        where id=${line.id}
      `;
    }
  });
}
Deno.serve(async(req:Request)=>{
  if(req.method!=="POST")return json({ok:false,error:"method_not_allowed"},405);
  if(!db)return json({ok:false,error:"direct_database_unavailable"},503);
  try{if(!await authorize(req))return json({ok:false,error:"unauthorized"},401);}
  catch(e){console.error("LINE queue auth unavailable",String(e));return json({ok:false,error:"queue_auth_unavailable"},503);}
  if(!await restReady())return json({ok:true,deferred:true,reason:"postgrest_unavailable"});
  try{
    const queued=await db`
      select message_id,event_type,event_payload
      from private.line_order_inbox
      where (status='queued' and (retry_after is null or retry_after<=now()))
         or (status='processing' and lease_expires_at<now())
      order by received_at asc limit 12
    `;
    const results:any[]=[];
    for(const row of queued){
      if(!await claim(String(row.message_id)))continue;
      try{
        if(row.event_type==="unsend")await processUnsend(row.event_payload);
        else await replayMessage(row.event_payload);
        await settle(String(row.message_id),true);
        results.push({id:String(row.message_id).slice(0,13),status:"processed"});
      }catch(e){
        const msg=e instanceof Error?e.message:String(e);
        await settle(String(row.message_id),false,msg);
        console.error("LINE inbox replay failed",String(row.message_id).slice(0,13),msg.slice(0,220));
        results.push({id:String(row.message_id).slice(0,13),status:"deferred"});
      }
    }
    return json({ok:true,deferred:false,processed:results.filter(x=>x.status==="processed").length,
      deferred_count:results.filter(x=>x.status==="deferred").length});
  }catch(e){
    console.error("LINE inbox drain failed",e instanceof Error?e.message:String(e));
    return json({ok:false,error:"queue_drain_failed"},500);
  }
});
