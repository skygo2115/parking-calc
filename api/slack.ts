// api/slack.ts
// Vercel Edge Function (Next.js/vanilla 둘 다 OK)
export const config = { runtime: "edge" };

/* ───────── 공통 유틸 ───────── */
const json = (o: any) =>
  new Response(JSON.stringify(o), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const text = (s = "") =>
  new Response(s, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

async function verify(headers: Headers, raw: string, secret: string) {
  try {
    const ts = headers.get("X-Slack-Request-Timestamp") || "";
    const sig = headers.get("X-Slack-Signature") || "";
    if (!ts || !sig) return false;
    if (Math.abs(Date.now() / 1000 - parseInt(ts, 10)) > 300) return false; // ±5m
    const base = `v0:${ts}:${raw}`;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(base)
    );
    const hex = [...new Uint8Array(mac)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const my = `v0=${hex}`;
    if (my.length !== sig.length) return false;
    let r = 0;
    for (let i = 0; i < my.length; i++) r |= my.charCodeAt(i) ^ sig.charCodeAt(i);
    return r === 0;
  } catch {
    return false;
  }
}

/* ───────── 날짜/계산 ───────── */
const idx = (d: string) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86400000);
const dow = (n: number) => (n + 4) % 7; // 1970-01-01=목
const isWE = (n: number) => {
  const d = dow(n);
  return d === 0 || d === 6;
};
const fmtHM = (m: number) => {
  const h = Math.floor(m / 60),
    mm = m % 60;
  return h ? (mm ? `${h}시간 ${mm}분` : `${h}시간`) : `${mm}분`;
};
const pad2 = (n: number) => String(n).padStart(2, "0");

function validate(p: any) {
  const N = (v: any) => (v === 0 || v === "0" ? 0 : v || v === 0 ? +v : NaN);
  const ih = N(p.in_hour),
    im = N(p.in_min),
    oh = N(p.out_hour),
    om = N(p.out_min);
  if (!p.in_date || !p.out_date) return "입차일/출차일을 선택하세요.";
  if ([ih, im, oh, om].some((n) => Number.isNaN(n))) return "시/분은 숫자만 입력하세요.";
  if (ih < 0 || ih > 24 || oh < 0 || oh > 24) return "시(HH)는 0–24 사이여야 합니다.";
  if (im < 0 || im > 59 || om < 0 || om > 59) return "분(MM)은 0–59 사이여야 합니다.";
  if (ih === 24 && im !== 0) return "입차 24시는 24:00만 가능합니다.";
  if (oh === 24 && om !== 0) return "출차 24시는 24:00만 가능합니다.";
  const inKey = idx(p.in_date) + (ih === 24 ? 1 : 0),
    outKey = idx(p.out_date) + (oh === 24 ? 1 : 0);
  const inHM = (ih === 24 ? 0 : ih) * 60 + im,
    outHM = (oh === 24 ? 0 : oh) * 60 + om;
  if (outKey * 1440 + outHM <= inKey * 1440 + inHM) return "출차는 입차보다 늦어야 합니다.";
  return null;
}

function calc(p: any) {
  const ih = p.in_hour === 24 ? 0 : +p.in_hour,
    im = +p.in_min;
  const oh = p.out_hour === 24 ? 0 : +p.out_hour,
    om = +p.out_min;
  const inKey = idx(p.in_date) + (+p.in_hour === 24 ? 1 : 0);
  const outKey = idx(p.out_date) + (+p.out_hour === 24 ? 1 : 0);
  const inHM = ih * 60 + im,
    outHM = oh * 60 + om;

  const total = outKey * 1440 + outHM - (inKey * 1440 + inHM);
  const weekendOnly = isWE(inKey) && isWE(outKey);

  const FREE = 20,
    UNIT = 15,
    ALLDAY = 19;
  const after = Math.max(0, total - FREE);
  let tickets = after === 0 ? 0 : Math.ceil(after / UNIT);
  const capped = !weekendOnly && tickets >= ALLDAY;
  if (capped) tickets = ALLDAY;
  const badge = capped && tickets === ALLDAY ? " · :label: *종일*" : "";
  const summary =
    `:car: *주차 계산 결과*\n` +
    `• 총 주차시간: *${fmtHM(total)}* (${total}분)\n` +
    `• 필요 권종: *${tickets}장*${badge}`;
  return { total, tickets, badge, summary };
}

/* ───────── Slack API & 로그 ───────── */
async function slack(method: string, body: any) {
  const r = await fetch("https://slack.com/api/" + method, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + (process.env.SLACK_BOT_TOKEN || ""),
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body || {}),
  });
  return await r.json();
}

const LOG_CH = process.env.SLACK_LOG_CHANNEL_ID || "";
async function logMsg(text: string) {
  if (!LOG_CH) return null; // 로그 채널 미설정이면 조용히 패스
  try {
    return await slack("chat.postMessage", { channel: LOG_CH, text });
  } catch {
    return null;
  }
}

/* ───────── 뷰 ───────── */
function inputView() {
  const d = new Date(),
    y = d.getUTCFullYear(),
    m = String(d.getUTCMonth() + 1).padStart(2, "0"),
    dd = String(d.getUTCDate()).padStart(2, "0");
  const initial = `${y}-${m}-${dd}`;
  return {
    type: "modal",
    callback_id: "parking_calc_submit",
    title: { type: "plain_text", text: "주차권 계산" },
    submit: { type: "plain_text", text: "계산" },
    close: { type: "plain_text", text: "취소" },
    blocks: [
      {
        type: "input",
        block_id: "in_date",
        element: { type: "datepicker", action_id: "in_date", initial_date: initial },
        label: { type: "plain_text", text: "입차일" },
      },
      {
        type: "input",
        block_id: "in_hour",
        element: {
          type: "plain_text_input",
          action_id: "in_hour",
          placeholder: { type: "plain_text", text: "0–24 (24:00 허용)" },
        },
        label: { type: "plain_text", text: "입차 시(HH)" },
      },
      {
        type: "input",
        block_id: "in_min",
        element: {
          type: "plain_text_input",
          action_id: "in_min",
          placeholder: { type: "plain_text", text: "0–59" },
        },
        label: { type: "plain_text", text: "입차 분(MM)" },
      },
      {
        type: "input",
        block_id: "out_date",
        element: { type: "datepicker", action_id: "out_date", initial_date: initial },
        label: { type: "plain_text", text: "출차일" },
      },
      {
        type: "input",
        block_id: "out_hour",
        element: {
          type: "plain_text_input",
          action_id: "out_hour",
          placeholder: { type: "plain_text", text: "0–24 (24:00 허용)" },
        },
        label: { type: "plain_text", text: "출차 시(HH)" },
      },
      {
        type: "input",
        block_id: "out_min",
        element: {
          type: "plain_text_input",
          action_id: "out_min",
          placeholder: { type: "plain_text", text: "0–59" },
        },
        label: { type: "plain_text", text: "출차 분(MM)" },
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: "24:00은 다음날 00:00으로 처리 • 숫자만 입력" }],
      },
    ],
  };
}

function resultView(summary: string, registerPayload?: string, registered = false) {
  const blocks: any[] = [{ type: "section", text: { type: "mrkdwn", text: summary } }];
  if (registerPayload && !registered) {
    blocks.push(
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: "confirm_register",
            value: registerPayload,
            text: { type: "plain_text", text: "등록 완료로 남기기" },
            style: "primary",
          },
        ],
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: "이 버튼을 누르면 로그 채널에 *등록 완료* 이력이 남습니다." }],
      }
    );
  }
  if (registered) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: ":white_check_mark: 등록 완료가 기록되었습니다." }],
    });
  }
  return {
    type: "modal",
    title: { type: "plain_text", text: "주차권 계산 결과" },
    close: { type: "plain_text", text: "닫기" },
    blocks,
  };
}

/* ───────── 핸들러 ───────── */
export default async function handler(req: Request) {
  if (req.method === "GET") return text("ok");

  const raw = await req.text();
  if (!(await verify(req.headers, raw, process.env.SLACK_SIGNING_SECRET || ""))) return text("");
  const params = new URLSearchParams(raw);
  const payloadStr = params.get("payload");

  // ── 상호작용(단축키/모달/버튼)
  if (payloadStr) {
    const payload = JSON.parse(payloadStr);

    // (1) 글로벌 단축키 → 모달 열기
    if (payload.type === "shortcut" && payload.callback_id === "open_parking_modal") {
      await logMsg(`:inbox_tray: 모달 열기 by <@${payload.user?.id}>`);
      await slack("views.open", { trigger_id: payload.trigger_id, view: inputView() });
      return json({});
    }

    // (2) 모달 제출 → 결과로 교체 + 자동 로그(계산 제출)
    if (payload.type === "view_submission" && payload.view?.callback_id === "parking_calc_submit") {
      const v: any = payload.view.state.values || {};
      const p = {
        in_date: v.in_date?.in_date?.selected_date,
        in_hour: parseInt(v.in_hour?.in_hour?.value, 10),
        in_min: parseInt(v.in_min?.in_min?.value, 10),
        out_date: v.out_date?.out_date?.selected_date,
        out_hour: parseInt(v.out_hour?.out_hour?.value, 10),
        out_min: parseInt(v.out_min?.out_min?.value, 10),
      };
      const err = validate(p);
      if (err) {
        await logMsg(`:x: 계산 실패 by <@${payload.user?.id}> — ${err} | 입력: ${JSON.stringify(p)}`);
        return json({ response_action: "update", view: resultView(`❗ ${err}`) });
      }
      const r = calc(p);
      const pretty = `${p.in_date} ${pad2(p.in_hour)}:${pad2(p.in_min)} → ${p.out_date} ${pad2(p.out_hour)}:${pad2(p.out_min)}`;
      const logRes = await logMsg(
        `📝 계산 제출 by <@${payload.user?.id}> — ${pretty} | ${r.total}분, ${r.tickets}장${r.badge || ""}`
      );
      const thread_ts = logRes && (logRes as any).ts;

      const registerPayload = JSON.stringify({
        in_date: p.in_date,
        in_hour: p.in_hour,
        in_min: p.in_min,
        out_date: p.out_date,
        out_hour: p.out_hour,
        out_min: p.out_min,
        total: r.total,
        tickets: r.tickets,
        badge: r.badge || "",
        thread_ts,
      });

      return json({ response_action: "update", view: resultView(r.summary, registerPayload, false) });
    }

    // (3) 모달 결과의 버튼들 처리
    if (payload.type === "block_actions") {
      const act = payload.actions?.[0];

      // 3-a) 슬래시 카드의 "모달 열기" 버튼
      if (act?.action_id === "open_parking_modal") {
        await logMsg(`:inbox_tray: 버튼→모달 열기 by <@${payload.user?.id}>`);
        await slack("views.open", { trigger_id: payload.trigger_id, view: inputView() });
        return json({});
      }

      // 3-b) 결과 모달의 "등록 완료로 남기기"
      if (act?.action_id === "confirm_register") {
        try {
          const data = JSON.parse(act.value || "{}");
          const user = payload.user?.id;
          const pretty = `${data.in_date} ${pad2(data.in_hour)}:${pad2(data.in_min)} → ${data.out_date} ${pad2(
            data.out_hour
          )}:${pad2(data.out_min)}`;
          await slack("chat.postMessage", {
            channel: LOG_CH,
            text: `✅ 등록 완료 by <@${user}> — ${pretty} | ${data.total}분, ${data.tickets}장${data.badge || ""}`,
            ...(data.thread_ts ? { thread_ts: data.thread_ts } : {}),
          });
          // 현재 모달을 "완료됨" 상태로 업데이트(버튼 제거)
          await slack("views.update", {
            view_id: payload.view?.id,
            view: resultView(
              `:car: *주차 계산 결과*\n• 총 주차시간: *${fmtHM(data.total)}* (${data.total}분)\n• 필요 권종: *${data.tickets}장*${data.badge || ""}`,
              undefined,
              true
            ),
          });
        } catch {}
        return json({});
      }

      return json({});
    }

    return json({});
  }

  // ── 슬래시 /pcalc → 에페메랄 카드(버튼으로 모달 열기)
  if (params.get("command") === "/pcalc") {
    const user = params.get("user_id") || "";
    await logMsg(`:zap: 슬래시 호출 by <@${user}> in #${params.get("channel_name") || ""}`);
    return json({
      response_type: "ephemeral",
      text: "주차권 계산을 시작합니다.",
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: "*주차권 계산을 시작합니다.* 아래 버튼을 눌러 모달을 열어주세요." },
        },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              action_id: "open_parking_modal",
              value: "open",
              text: { type: "plain_text", text: "모달 열기" },
            },
          ],
        },
      ],
    });
  }

  return text("");
}

