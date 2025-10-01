// api/slack.ts
export const config = { runtime: "edge" };

/* ───────── 공통 유틸 ───────── */
const json = (o:any)=>new Response(JSON.stringify(o),{status:200,headers:{"content-type":"application/json; charset=utf-8"}});
const text = (s="")=>new Response(s,{status:200,headers:{"content-type":"text/plain; charset=utf-8"}});

async function verify(headers: Headers, raw: string, secret: string) {
  try {
    const ts = headers.get("X-Slack-Request-Timestamp") || "";
    const sig = headers.get("X-Slack-Signature") || "";
    if (!ts || !sig) return false;
    if (Math.abs(Date.now()/1000 - parseInt(ts,10)) > 300) return false;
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

const fmtHM=(m:number)=>{const h=Math.floor(m/60),mm=m%60;return h?(mm?`${h}시간 ${mm}분`:`${h}시간`):`${mm}분`;};
const pad2=(n:number)=>String(n).padStart(2,"0");

/* 0값 단위는 생략해서 한국어 기간 문자열 생성 */
function fmtDurationKo(days:number,hours:number,mins:number){
  const parts:string[]=[];
  if (days>0) parts.push(`${days}일`);
  if (hours>0) parts.push(`${hours}시간`);
  if (mins>0) parts.push(`${mins}분`);
  if (parts.length===0) return "0분";
  return parts.join(" ");
}

/* ───────── 계산 ───────── */
function validateDuration(p:{days:number,hours:number,mins:number}) {
  const {days,hours,mins}=p;
  if ([days,hours,mins].some(n => Number.isNaN(n))) return "일/시간/분은 숫자만 입력하세요.";
  if (days < 0) return "일 수는 0 이상이어야 합니다.";
  if (hours < 0 || hours > 23) return "시간(HH)은 0–23 사이여야 합니다.";
  if (mins < 0 || mins > 59) return "분(MM)은 0–59 사이여야 합니다.";
  const total = days*1440 + hours*60 + mins;
  if (total <= 0) return "총 주차시간은 0분보다 커야 합니다.";
  return null;
}

function calcByDuration(totalMinutes:number, weekendOnly:boolean){
  const FREE=20, UNIT=15, ALLDAY=19;
  const after = Math.max(0, totalMinutes - FREE);
  let tickets = after === 0 ? 0 : Math.ceil(after / UNIT);
  const capped = (!weekendOnly && tickets >= ALLDAY);
  if (capped) tickets = ALLDAY;
  const badge = capped && tickets===ALLDAY ? " · :label: *종일*" : "";
  const summary = `:car: *주차 계산 결과*\n• 총 주차시간: *${fmtHM(totalMinutes)}* (${totalMinutes}분)\n• 필요 권종: *${tickets}장*${badge}`;
  return { total: totalMinutes, tickets, badge, summary };
}

/* ───────── Slack API & 로그 ───────── */
async function slack(method:string, body:any){
  const r = await fetch("https://slack.com/api/"+method,{
    method:"POST",
    headers:{ "Authorization":"Bearer "+(process.env.SLACK_BOT_TOKEN||""), "Content-Type":"application/json; charset=utf-8" },
    body: JSON.stringify(body||{})
  });
  return await r.json();
}

const LOG_CH = process.env.SLACK_LOG_CHANNEL_ID || "";
async function logMsg(text:string){ if(!LOG_CH) return null; try{ return await slack("chat.postMessage",{channel:LOG_CH,text}); }catch{return null;} }

/* ───────── 뷰(모달) ───────── */
function inputView(){
  return {
    type:"modal", callback_id:"parking_calc_duration_submit",
    title:{type:"plain_text",text:"주차권 계산"},
    submit:{type:"plain_text",text:"계산"}, close:{type:"plain_text",text:"취소"},
    blocks:[
      {type:"section", text:{type:"mrkdwn", text:"*주차 기간을 입력하세요.*\n예) `3일 12시간 23분` 또는 `2시간 30분`(일 생략 가능) — 숫자만 입력"}},
      {type:"input", block_id:"d_days", optional: true,
        element:{type:"plain_text_input", action_id:"days", placeholder:{type:"plain_text", text:"정수 (미입력 시 0일)" }},
        label:{type:"plain_text", text:"일(days, 선택)"}},
      {type:"input", block_id:"d_hours",
        element:{type:"plain_text_input", action_id:"hours", placeholder:{type:"plain_text", text:"0–23" }},
        label:{type:"plain_text", text:"시간(hours)"}},
      {type:"input", block_id:"d_mins",
        element:{type:"plain_text_input", action_id:"mins", placeholder:{type:"plain_text", text:"0–59" }},
        label:{type:"plain_text", text:"분(minutes)"}},
      {type:"input", optional:true, block_id:"we",
        element:{ type:"checkboxes", action_id:"we",
          options:[{ text:{type:"plain_text", text:"주말-주말 이용(상한 19장 해제)"}, value:"weekend"}] },
        label:{ type:"plain_text", text:"상한 해제 조건" }},
      {type:"context", elements:[{type:"mrkdwn", text:"규칙: 최초 20분 무료 → 15분 단위 올림 → 평일/혼합은 최대 19장(=종일), *주말-주말* 체크 시 상한 해제"}]}
    ],
  };
}

function resultView(summary:string, registerPayload?:string, registered=false){
  const blocks:any[] = [{ type:"section", text:{ type:"mrkdwn", text: summary } }];
  if (registerPayload && !registered){
    blocks.push(
      { type:"actions", elements:[
        { type:"button", action_id:"confirm_register", value: registerPayload, text:{ type:"plain_text", text:"등록 완료로 남기기" }, style:"primary" }
      ]},
      { type:"context", elements:[{ type:"mrkdwn", text:"버튼을 누르면 로그 채널에 *등록 완료* 이력이 남습니다." }]}
    );
  }
  if (registered){
    blocks.push({ type:"context", elements:[{ type:"mrkdwn", text:":white_check_mark: 등록 완료가 기록되었습니다." }]});
  }
  return { type:"modal", title:{type:"plain_text",text:"주차권 계산 결과"}, close:{type:"plain_text",text:"닫기"}, blocks };
}

/* ───────── 핸들러 ───────── */
export default async function handler(req: Request) {
  if (req.method === "GET") return text("ok");
  const raw = await req.text();
  if (!(await verify(req.headers, raw, process.env.SLACK_SIGNING_SECRET || ""))) return text("");
  const params = new URLSearchParams(raw);
  const payloadStr = params.get("payload");

  // 상호작용(단축키/모달/버튼)
  if (payloadStr){
    const payload = JSON.parse(payloadStr);

    // (1) 글로벌 단축키 → 모달 열기
    if (payload.type === "shortcut" && payload.callback_id === "open_parking_modal") {
      await logMsg(`:inbox_tray: 모달 열기 by <@${payload.user?.id}>`);
      await slack("views.open", { trigger_id: payload.trigger_id, view: inputView() });
      return json({});
    }

    // (2) 모달 제출(기간 입력) → 결과 교체 + 로그
    if (payload.type === "view_submission" && payload.view?.callback_id === "parking_calc_duration_submit"){
      const v:any = payload.view.state.values || {};

      // days는 빈 값이면 0으로 처리
      const daysRaw  = (v.d_days?.days?.value ?? "").trim();
      const days  = daysRaw === "" ? 0 : parseInt(daysRaw, 10);

      const hours = parseInt((v.d_hours?.hours?.value ?? "").trim(), 10);
      const mins  = parseInt((v.d_mins?.mins?.value ?? "").trim(), 10);
      const weekendOnly = !!(v.we?.we?.selected_options && v.we.we.selected_options.length);

      const err = validateDuration({days,hours,mins});
      if (err){
        await logMsg(`:x: 계산 실패 by <@${payload.user?.id}> — ${err} | 입력: ${fmtDurationKo(days,hours,mins)} (WE:${weekendOnly ? "Y":"N"})`);
        return json({ response_action:"update", view: resultView(`❗ ${err}`) });
      }

      const total = days*1440 + hours*60 + mins;
      const r = calcByDuration(total, weekendOnly);

      // 자동 로그(계산 제출)
      const pretty = fmtDurationKo(days,hours,mins);
      const logRes = await logMsg(`📝 계산 제출 by <@${payload.user?.id}> — ${pretty} (WE:${weekendOnly ? "Y":"N"}) | ${r.total}분, ${r.tickets}장${r.badge||""}`);
      const thread_ts = logRes && (logRes as any).ts;

      const registerPayload = JSON.stringify({
        days, hours, mins, weekendOnly,
        total: r.total, tickets: r.tickets, badge: r.badge||"",
        thread_ts
      });

      return json({ response_action:"update", view: resultView(r.summary, registerPayload, false) });
    }

    // (3) “등록 완료로 남기기” 버튼
    if (payload.type === "block_actions"){
      const act = payload.actions?.[0];
      if (act?.action_id === "confirm_register"){
        try{
          const data = JSON.parse(act.value || "{}");
          const user = payload.user?.id;
          const pretty = fmtDurationKo(data.days, data.hours, data.mins);
          await slack("chat.postMessage", {
            channel: LOG_CH,
            text: `✅ 등록 완료 by <@${user}> — ${pretty} (WE:${data.weekendOnly ? "Y":"N"}) | ${data.total}분, ${data.tickets}장${data.badge||""}`,
            ...(data.thread_ts ? { thread_ts: data.thread_ts } : {})
          });
          await slack("views.update", {
            view_id: payload.view?.id,
            view: resultView(`:car: *주차 계산 결과*\n• 총 주차시간: *${fmtHM(data.total)}* (${data.total}분)\n• 필요 권종: *${data.tickets}장*${data.badge||""}`, undefined, true)
          });
        } catch {}
        return json({});
      }
      return json({});
    }

    return json({});
  }

  // 슬래시 /pcalc → 에페메랄 카드(모달 열기 버튼)
  if (params.get("command") === "/pcalc") {
    const user = params.get("user_id") || "";
    await logMsg(`:zap: 슬래시 호출 by <@${user}> in #${params.get("channel_name") || ""}`);
    return json({
      response_type: "ephemeral",
      text: "주차권 계산을 시작합니다.",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "*주차권 계산을 시작합니다.* 아래 버튼을 눌러 모달을 열어주세요." } },
        { type: "actions", elements: [
          { type: "button", action_id: "open_parking_modal", value: "open", text: { type: "plain_text", text: "모달 열기" } }
        ] }
      ]
    });
  }

  return text("");
}
