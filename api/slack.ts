// api/slack.ts  (Vercel Edge Function, 1파일 완성)
export const config = { runtime: "edge" };

// ── 유틸 ─────────────────────────────────
const json = (o:any)=>new Response(JSON.stringify(o),{status:200,headers:{"content-type":"application/json; charset=utf-8"}});
const text = (s="")=>new Response(s,{status:200,headers:{"content-type":"text/plain; charset=utf-8"}});

async function verify(headers: Headers, raw: string, secret: string) {
  try {
    const ts = headers.get("X-Slack-Request-Timestamp") || "";
    const sig = headers.get("X-Slack-Signature") || "";
    if (!ts || !sig) return false;
    if (Math.abs(Date.now()/1000 - parseInt(ts,10)) > 300) return false; // ±5분
    const base = `v0:${ts}:${raw}`;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(base));
    const hex = [...new Uint8Array(mac)].map(b=>b.toString(16).padStart(2,"0")).join("");
    const my = `v0=${hex}`;
    if (my.length !== sig.length) return false;
    let r=0; for (let i=0;i<my.length;i++) r |= my.charCodeAt(i) ^ sig.charCodeAt(i);
    return r===0;
  } catch { return false; }
}

const idx = (d:string)=>Math.floor(Date.parse(`${d}T00:00:00Z`)/86400000);
const dow = (n:number)=>(n+4)%7; // 1970-01-01=목
const isWE = (n:number)=>{const d=dow(n);return d===0||d===6;};
const fmtHM=(m:number)=>{const h=Math.floor(m/60),mm=m%60;return h?(mm?`${h}시간 ${mm}분`:`${h}시간`):`${mm}분`;};

function validate(p:any){
  const N=(v:any)=>(v===0||v==="0")?0:(v||v===0?+v:NaN);
  const ih=N(p.in_hour), im=N(p.in_min), oh=N(p.out_hour), om=N(p.out_min);
  if(!p.in_date||!p.out_date) return "입차일/출차일을 선택하세요.";
  if([ih,im,oh,om].some((n)=>Number.isNaN(n))) return "시/분은 숫자만 입력하세요.";
  if(ih<0||ih>24||oh<0||oh>24) return "시(HH)는 0–24 사이여야 합니다.";
  if(im<0||im>59||om<0||om>59) return "분(MM)은 0–59 사이여야 합니다.";
  if(ih===24&&im!==0) return "입차 24시는 24:00만 가능합니다.";
  if(oh===24&&om!==0) return "출차 24시는 24:00만 가능합니다.";

  const inKey=idx(p.in_date)+(ih===24?1:0), outKey=idx(p.out_date)+(oh===24?1:0);
  const inHM=(ih===24?0:ih)*60+im, outHM=(oh===24?0:oh)*60+om;
  if(outKey*1440+outHM <= inKey*1440+inHM) return "출차는 입차보다 늦어야 합니다.";
  return null;
}

function calcText(p:any){
  const ih=p.in_hour===24?0:+p.in_hour,  im=+p.in_min;
  const oh=p.out_hour===24?0:+p.out_hour, om=+p.out_min;
  const inKey=idx(p.in_date)+(+p.in_hour===24?1:0);
  const outKey=idx(p.out_date)+(+p.out_hour===24?1:0);
  const inHM=ih*60+im, outHM=oh*60+om;

  const total=(outKey*1440+outHM)-(inKey*1440+inHM);
  const weekendOnly = isWE(inKey) && isWE(outKey);

  const FREE=20, UNIT=15, ALLDAY=19;
  const after=Math.max(0,total-FREE);
  let tickets = after===0 ? 0 : Math.ceil(after/UNIT);
  const capped = (!weekendOnly && tickets>=ALLDAY);
  if (capped) tickets = ALLDAY;

  const badge = capped && tickets===ALLDAY ? " · :label: *종일*" : "";
  return `:car: *주차 계산 결과*\n• 총 주차시간: *${fmtHM(total)}* (${total}분)\n• 필요 권종: *${tickets}장*${badge}`;
}

function inputView(){
  const d=new Date(), y=d.getUTCFullYear(), m=String(d.getUTCMonth()+1).padStart(2,"0"), dd=String(d.getUTCDate()).padStart(2,"0");
  const initial=`${y}-${m}-${dd}`;
  return {
    type:"modal", callback_id:"parking_calc_submit",
    title:{type:"plain_text",text:"주차권 계산"},
    submit:{type:"plain_text",text:"계산"}, close:{type:"plain_text",text:"취소"},
    blocks:[
      {type:"input",block_id:"in_date", element:{type:"datepicker",action_id:"in_date",initial_date:initial}, label:{type:"plain_text",text:"입차일"}},
      {type:"input",block_id:"in_hour", element:{type:"plain_text_input",action_id:"in_hour",placeholder:{type:"plain_text",text:"0–24 (24:00 허용)"}}, label:{type:"plain_text",text:"입차 시(HH)"}},
      {type:"input",block_id:"in_min",  element:{type:"plain_text_input",action_id:"in_min", placeholder:{type:"plain_text",text:"0–59"}}, label:{type:"plain_text",text:"입차 분(MM)"}},
      {type:"input",block_id:"out_date",element:{type:"datepicker",action_id:"out_date",initial_date:initial}, label:{type:"plain_text",text:"출차일"}},
      {type:"input",block_id:"out_hour",element:{type:"plain_text_input",action_id:"out_hour",placeholder:{type:"plain_text",text:"0–24 (24:00 허용)"}}, label:{type:"plain_text",text:"출차 시(HH)"}},
      {type:"input",block_id:"out_min", element:{type:"plain_text_input",action_id:"out_min", placeholder:{type:"plain_text",text:"0–59"}}, label:{type:"plain_text",text:"출차 분(MM)"}},
      {type:"context",elements:[{type:"mrkdwn",text:"24:00은 다음날 00:00으로 처리 • 숫자만 입력"}]},
    ],
  };
}
function resultView(text:string){
  return { type:"modal", title:{type:"plain_text",text:"주차권 계산 결과"}, close:{type:"plain_text",text:"닫기"},
           blocks:[{type:"section",text:{type:"mrkdwn",text}}] };
}

async function slack(method:string, body:any){
  const r = await fetch("https://slack.com/api/"+method,{
    method:"POST",
    headers:{ "Authorization":"Bearer "+(process.env.SLACK_BOT_TOKEN||""), "Content-Type":"application/json; charset=utf-8" },
    body: JSON.stringify(body||{})
  });
  return await r.json();
}

export default async function handler(req: Request) {
  if (req.method === "GET") return text("ok");

  const raw = await req.text();
  if (!(await verify(req.headers, raw, process.env.SLACK_SIGNING_SECRET || ""))) return text(""); // 실패배너 방지
  const params = new URLSearchParams(raw);
  const payloadStr = params.get("payload");

  // 1) 글로벌 단축키 → 모달 열기
  if (payloadStr) {
    const payload = JSON.parse(payloadStr);
    if (payload.type === "shortcut" && payload.callback_id === "open_parking_modal") {
      await slack("views.open", { trigger_id: payload.trigger_id, view: inputView() });
      return json({}); // ACK
    }
    // 2) 모달 제출 → 결과로 교체
    if (payload.type === "view_submission" && payload.view?.callback_id === "parking_calc_submit") {
      const v:any = payload.view.state.values || {};
      const p = {
        in_date:  v.in_date?.in_date?.selected_date,
        in_hour:  parseInt(v.in_hour?.in_hour?.value,10),
        in_min:   parseInt(v.in_min?.in_min?.value,10),
        out_date: v.out_date?.out_date?.selected_date,
        out_hour: parseInt(v.out_hour?.out_hour?.value,10),
        out_min:  parseInt(v.out_min?.out_min?.value,10),
      };
      const err = validate(p);
      const t = err ? `❗ ${err}` : calcText(p);
      return json({ response_action:"update", view: resultView(t) });
    }
    return json({});
  }

  return text("");
}
