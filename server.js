/**
 * server.js — 리더스 AI 비서 백엔드 서버
 *
 * 역할 4가지:
 *   1) 음성인식(STT) 중계 — leaders-ai-assistant.html이 iOS 등 Web Speech API
 *      미지원 환경에서 녹음한 오디오를 받아 OpenAI Whisper API로 전달
 *   1-1) 음성 합성(TTS) — 답변을 소리로 읽어줄 때, 브라우저 자체 음성합성이
 *      지원되지 않는 환경(카카오톡 인앱 브라우저 등)에서도 항상 동일하게
 *      소리가 나도록 OpenAI TTS로 mp3를 만들어 내려줌
 *   2) 로그인/회원가입 — 설계사별 별도 계정 (자체 아이디/비밀번호, JWT)
 *   3) 개인 일정 저장 — 카테고리(미팅/계약/방문/개인/기타)별로 DB에 저장,
 *      로그인한 사용자 본인 것만 조회/삭제 가능
 *   4) 첨부 사진/서류 분석 — 채팅 중 올린 사진(고객 서류, 상품 팜플렛 등)을
 *      OpenAI Vision(gpt-4o-mini)으로 분석해 질문에 답변. 파일은 저장하지 않고
 *      요청 처리 후 즉시 버립니다.
 *   5) 관리자 기능(3단계 권한: 설계사/지사장/상무) — 지사장은 자기 지사 소속
 *      설계사만 승인/관리, 상무는 전체 지사·설계사를 보고 지사·지사장 계정을
 *      만들 수 있습니다. 약관·보상사례 공용 DB도 여기서 관리하며, 수정하면
 *      모든 설계사 화면에 즉시 반영됩니다.
 *   6) 지사 목록 — 회원가입 화면에서 소속 지사를 선택하는 데 사용
 *
 * Railway 같은 Node.js 호스팅에 올려서 쓰도록 만들어졌습니다
 * (m.leadersfc.co.kr은 정적 파일만 호스팅하는 카페24라 이 서버는
 * 별도 호스팅(Railway)에 둡니다).
 *
 * 로컬 실행
 *   1) npm install
 *   2) cp .env.example .env  →  .env 안에 값 채우기
 *   3) npm start
 *   4) http://localhost:3000 으로 헬스체크 확인
 *
 * Railway 배포는 이 폴더의 README.md를 참고하세요.
 */

const express = require('express');
const multer = require('multer');
const FormData = require('form-data');
const { initDb, pool } = require('./db');
const { router: authRoutes, verifyToken, requireSuperAdmin } = require('./auth');
const knowledge = require('./knowledge');
const scheduleRoutes = require('./schedule');
const adminRoutes = require('./admin');
const contentRoutes = require('./content');
const branchRoutes = require('./branches');

const app = express();
app.use(express.json({ limit: '5mb' }));
const upload = multer({ limits: { fileSize: 15 * 1024 * 1024 } }); // 오디오/이미지는 메모리에만 잠깐 보관 후 즉시 폐기, 15MB 제한

// ── CORS 설정 ──────────────────────────────────────────────
// leaders-ai-assistant.html은 m.leadersfc.co.kr(카페24)에서 열리고,
// 이 서버는 Railway의 다른 도메인에서 돌아가므로 "다른 출처(cross-origin)"
// 요청이 됩니다. ALLOWED_ORIGINS 환경변수에 허용할 도메인을 콤마로
// 나열하세요. 비워두면 개발 편의상 전체 허용(*)으로 동작합니다.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (allowedOrigins.length === 0) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Railway/모니터링용 헬스체크 — 브라우저로 서버 주소만 열어도 정상 배포 확인 가능
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: '리더스 AI 비서 백엔드 서버' });
});

// ── 화면 파일(리더스 AI 비서) 제공 — 같은 서버에서 /assistant/ 로 열립니다 ──
app.use('/assistant', require('express').static(require('path').join(__dirname, 'public', 'assistant'), {
  setHeaders: (res, filePath) => { if (/\.(html|json)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache'); },
}));

// ── 1) 음성인식(STT) ──────────────────────────────────────────
app.post('/api/stt', upload.single('audio'), async (req, res) => {
  if (!process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  }
  if (!req.file) {
    return res.status(400).json({ error: '오디오 파일이 전달되지 않았습니다.' });
  }

  try {
    const form = new FormData();
    form.append('file', req.file.buffer, {
      filename: 'recording.webm',
      contentType: req.file.mimetype || 'audio/webm',
    });
    form.append('model', 'whisper-1');
    form.append('language', 'ko'); // 한국어로 고정

    const openaiRes = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        ...form.getHeaders(),
      },
      body: form,
    });

    if (!openaiRes.ok) {
      const errText = await openaiRes.text();
      console.error('Whisper API 오류:', errText);
      return res.status(502).json({ error: 'STT 서비스 호출에 실패했습니다.' });
    }

    const data = await openaiRes.json();
    res.json({ text: data.text || '' });
  } catch (err) {
    console.error('STT 처리 중 오류:', err);
    res.status(500).json({ error: '서버 내부 오류' });
  }
});

// ── 1-1) 음성 합성(TTS) ──────────────────────────────────────────
// 브라우저 자체 음성합성(Web Speech API)은 카카오톡 인앱 브라우저 등 일부
// 환경에서 아예 지원되지 않아 화면에 답은 뜨는데 소리만 안 나는 경우가
// 있습니다. 그래서 답변 음성은 서버에서 OpenAI TTS로 mp3 파일을 만들어
// 내려주는 방식을 기본으로 씁니다 — 어떤 브라우저(카카오톡 포함)에서
// 열어도 항상 동일하게 소리가 납니다.
// ── Azure 한국어 신경망 음성 (설정되어 있을 때만 사용, 없으면 OpenAI 음성) ──────
// Railway 환경변수: AZURE_SPEECH_KEY, AZURE_SPEECH_REGION (예: koreacentral)
const AZURE_VOICES = ['ko-KR-SunHiNeural', 'ko-KR-JiMinNeural', 'ko-KR-SeoHyeonNeural', 'ko-KR-YuJinNeural',
  'ko-KR-HyunsuNeural', 'ko-KR-InJoonNeural', 'ko-KR-BongJinNeural', 'ko-KR-GookMinNeural', 'ko-KR-SoonBokNeural',
  // 다국어(Multilingual) 음성 — 한국어도 읽을 수 있고 한국어 전용 음성과 음색이 많이 달라 다양성을 높여 줍니다.
  'en-US-AndrewMultilingualNeural', 'en-US-BrianMultilingualNeural', 'en-US-AvaMultilingualNeural', 'en-US-EmmaMultilingualNeural',
  'fr-FR-RemyMultilingualNeural', 'fr-FR-VivienneMultilingualNeural', 'de-DE-FlorianMultilingualNeural', 'de-DE-SeraphinaMultilingualNeural',
  'it-IT-GiuseppeMultilingualNeural', 'pt-BR-ThalitaMultilingualNeural', 'ja-JP-MasaruMultilingualNeural'];
const azureConfigured = () => !!(process.env.AZURE_SPEECH_KEY && /^[a-z0-9-]{2,40}$/.test((process.env.AZURE_SPEECH_REGION || '').trim().toLowerCase()));
app.get('/api/tts/config', (req, res) => res.json({ azure: azureConfigured(), azureVoices: azureConfigured() ? AZURE_VOICES : [] }));

async function azureSpeak(text, voice, style, speed, pitchPct) {
  const region = process.env.AZURE_SPEECH_REGION.trim().toLowerCase();
  let rate = Math.round(((Math.min(1.3, Math.max(0.8, Number(speed) || 1))) - 1) * 100);
  let pitch = '0%';
  const pp = Math.max(-25, Math.min(25, Math.round(Number(pitchPct) || 0)));
  if (style === 'calm') { rate -= 8; pitch = '-2%'; }
  else if (style === 'bright') { rate += 4; pitch = '+4%'; }
  else if (style === 'news') { rate += 2; }
  if (pp) { const cur = parseInt(pitch, 10) || 0; const v = Math.max(-30, Math.min(30, cur + pp)); pitch = (v >= 0 ? '+' : '') + v + '%'; }
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="ko-KR"><voice name="${voice}"><prosody rate="${rate >= 0 ? '+' : ''}${rate}%" pitch="${pitch}">${esc(text)}</prosody></voice></speak>`;
  const r = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': process.env.AZURE_SPEECH_KEY.trim(),
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-96kbitrate-mono-mp3',
      'User-Agent': 'LeadersAIAssistant',
    },
    body: ssml,
  });
  if (!r.ok) throw new Error(`Azure HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) throw new Error('Azure 빈 오디오');
  return buf;
}

app.post('/api/tts', async (req, res) => {
  const { text, voice, style, speed, pitch, persona, fallback } = req.body || {};
  if (!text || !text.trim()) {
    return res.status(400).json({ error: '읽어줄 텍스트가 없습니다.' });
  }
  // Azure 한국어 음성을 골랐고 설정이 되어 있으면 Azure로, 실패하면 OpenAI 음성으로 대신합니다.
  if (AZURE_VOICES.includes(voice) && azureConfigured()) {
    try {
      const buf = await azureSpeak(text.slice(0, 1500), voice, style, speed, pitch);
      res.set('Content-Type', 'audio/mpeg');
      return res.send(buf);
    } catch (e) {
      console.error('Azure TTS 실패:', e.message);
    }
  }
  if (!process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  }
  const allowedVoices = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse', 'marin', 'cedar'];
  const useVoice = allowedVoices.includes(voice) ? voice : allowedVoices.includes(fallback) ? fallback : (/Neural$/.test(voice || '') && /(HyunsuNeural|InJoonNeural|BongJinNeural|GookMinNeural)/.test(voice) ? 'onyx' : 'nova');
  const STYLES = {
    counsel: 'Speak in natural, fluent Korean as a warm, trustworthy insurance counselor. Calm, kind and reassuring, with gentle pauses.',
    expert: 'Speak in natural, fluent Korean as a calm, authoritative financial expert. Clear, steady and professional.',
    bright: 'Speak in natural, fluent Korean in a bright, friendly and energetic tone, like a cheerful assistant.',
    calm: 'Speak in natural, fluent Korean slowly and softly, in a relaxed, soothing tone.',
    news: 'Speak in natural, fluent Korean with crisp, precise articulation like a professional announcer.',
  };
  const instructions = (STYLES[style] || STYLES.counsel) + (typeof persona === 'string' && persona ? ' ' + persona.replace(/[^\w\s.,'\-]/g, '').slice(0, 220) : '');
  const sp = Math.min(1.3, Math.max(0.8, Number(speed) || 1));
  const input = text.slice(0, 1500);
  const primary = process.env.TTS_MODEL || 'gpt-4o-mini-tts';

  // 1순위: 고급 음성 모델(말투 지시·속도) → 실패하면 속도/지시 없이 → 그래도 안 되면 기본 tts-1
  const attempts = [
    { model: primary, voice: useVoice, input, instructions, speed: sp, response_format: 'mp3' },
    { model: primary, voice: useVoice, input, instructions, response_format: 'mp3' },
    { model: 'tts-1', voice: ['alloy', 'echo', 'fable', 'nova', 'onyx', 'shimmer'].includes(useVoice) ? useVoice : 'nova', input, speed: sp, response_format: 'mp3' },
  ];
  try {
    let lastErr = '';
    for (const body of attempts) {
      const openaiRes = await fetch('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (openaiRes.ok) {
        const arrayBuffer = await openaiRes.arrayBuffer();
        res.set('Content-Type', 'audio/mpeg');
        return res.send(Buffer.from(arrayBuffer));
      }
      lastErr = (await openaiRes.text()).slice(0, 300);
      console.error(`TTS 실패(${body.model}):`, lastErr);
    }
    return res.status(502).json({ error: '음성 합성 서비스 호출에 실패했습니다.' });
  } catch (err) {
    console.error('TTS 처리 중 오류:', err);
    res.status(500).json({ error: '서버 내부 오류' });
  }
});

// 메시지 안에 포함된 간단한 HTML을 사람이 읽는 글자만 남도록 정리합니다
// (블로그/홈페이지 글 요약 기능에서 사용)
function extractTextFromHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// 사용자가 채팅에 붙여넣은 URL(블로그/홈페이지 주소)을 서버가 직접 불러와
// 본문 텍스트만 뽑아냅니다. 로그인/결제 등이 필요한 페이지, 접속을
// 차단하는 사이트는 실패할 수 있고, 그 경우 AI가 솔직히 안내합니다.
async function fetchPageText(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const r = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LeadersAIBot/1.0; +https://leadersfp.co.kr)' },
    });
    clearTimeout(timeout);
    if (!r.ok) return null;
    const contentType = r.headers.get('content-type') || '';
    if (!contentType.includes('text/html') && !contentType.includes('text')) return null;
    const html = await r.text();
    const text = extractTextFromHtml(html);
    return text.slice(0, 8000); // 너무 긴 페이지는 앞부분만 사용
  } catch (err) {
    clearTimeout(timeout);
    return null;
  }
}

// ── 웹검색 (OpenAI Responses API web_search 도구) ─────────────────
// 네이버 검색 API 키 없이, 이미 쓰고 있는 OPENAI_API_KEY만으로 동작합니다.
// 로그인이 필요한 카페/SNS 글은 읽을 수 없고, 공개된 웹페이지만 대상입니다.
// 모델은 환경변수 SEARCH_MODEL로 바꿀 수 있고, 안 되면 다음 후보로 자동 시도합니다.
const SEARCH_TRIGGER = /검색|찾아|알아봐|알아봐줘|최신|최근|뉴스|요즘|트렌드|후기|블로그|카페|홈페이지|사이트|유튜브|sns|인스타|페이스북/i;
async function webSearch(query, history, diag) {
  diag = diag || [];
  const models = [process.env.SEARCH_MODEL, 'gpt-4.1-mini', 'gpt-4.1'].filter(Boolean);
  let weak = null; // 출처 없이 끝난 결과는 보관만 하고 다음 모델로 한 번 더 시도
  const context = (history || []).slice(-4).map(h => `${h.role === 'user' ? '사용자' : '비서'}: ${h.content}`).join('\n');
  const today = new Date().toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'long', day: 'numeric' });
  const input = `${context ? '[직전 대화]\n' + context + '\n\n' : ''}오늘 날짜: ${today}\n[요청]\n${query}\n\n반드시 웹검색 도구로 한국어 검색어를 직접 만들어 검색한 뒤, 가장 최근의 공개 기사·게시글 3~5건을 찾아 각각 제목, 날짜, 핵심 내용을 한국어로 정리하세요. 요청이 막연하면 가장 합리적인 검색어(예: "보험 업계 뉴스", "보험 설계사 제도 변경")로 검색하세요. 검색 결과에 실제로 있는 내용만 쓰되, "확인할 수 없다"고 답하기 전에 검색어를 바꿔 한 번 더 검색하세요.`;
  console.log('[웹검색] 시작:', query.slice(0, 60), '| 후보 모델:', models.join(','));
  for (const model of models) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      const r = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'KR' } }],
          tool_choice: 'required',
          input,
        }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!r.ok) {
        const errBody = (await r.text()).slice(0, 500);
        console.error(`웹검색 실패(${model}):`, errBody);
        diag.push({ model, status: r.status, error: errBody });
        continue;
      }
      const data = await r.json();
      let text = '';
      const sources = [];
      const seen = new Set();
      for (const item of data.output || []) {
        if (item.type !== 'message') continue;
        for (const c of item.content || []) {
          if (c.type === 'output_text') {
            text += c.text || '';
            for (const a of c.annotations || []) {
              if (a.type === 'url_citation' && a.url && !seen.has(a.url)) {
                seen.add(a.url);
                sources.push({ title: a.title, url: a.url.replace(/[?&]utm_source=openai$/, '') });
              }
            }
          }
        }
      }
      console.log(`[웹검색] ${model} 응답 수신 — 본문 ${text.length}자, 출처 ${sources.length}개, 항목: ${(data.output || []).map(o => o.type).join(',')}`);
      diag.push({ model, status: 200, textLength: text.length, sources: sources.length, outputTypes: (data.output || []).map(o => o.type) });
      if (text && sources.length) return { text: text.slice(0, 6000), sources };
      if (text && !weak) weak = { text: text.slice(0, 6000), sources };
    } catch (e) {
      console.error(`웹검색 오류(${model}):`, e.message);
      diag.push({ model, exception: e.message });
    }
  }
  return weak;
}

// ── 월별 상품자료 불러오기 ─────────────────────────────────────
// 상품·경쟁력·비교 같은 질문이면, 관리자가 올려둔 자료를 AI에게 읽혀서 분석하게 합니다.
const PRODUCT_TRIGGER = /상품|경쟁력|비교|추천|보험사|생명|손해|특약|보험료|가입|보장|신상품|판매|시책|인기|유리|장단점/;
const PRODUCT_CHAR_BUDGET = 70000;
async function loadProductDocs(message) {
  try {
    const months = (await pool.query('SELECT DISTINCT month FROM product_docs ORDER BY month DESC')).rows.map(r => r.month);
    if (!months.length) return [];
    let target = months[0];
    const mm = message.match(/(\d{1,2})\s*월/);
    if (mm) {
      const want = String(mm[1]).padStart(2, '0');
      const found = months.find(m => m.endsWith('-' + want));
      if (found) target = found;
    }
    const rows = (await pool.query(
      'SELECT company, title, content, month FROM product_docs WHERE month = $1 ORDER BY company, id', [target]
    )).rows;
    const total = rows.reduce((n, r) => n + r.content.length, 0);
    const ratio = total > PRODUCT_CHAR_BUDGET ? PRODUCT_CHAR_BUDGET / total : 1;
    return rows.map(r => ({
      ...r,
      content: r.content.slice(0, Math.max(3000, Math.floor(r.content.length * ratio))),
      truncated: ratio < 1,
    }));
  } catch (e) {
    console.error('상품자료 조회 오류:', e.message);
    return [];
  }
}

// ── 1-2) AI 상담(대화형) ────────────────────────────────────────
// 기존에는 질문 속 특정 단어("암" 등)만 보고 미리 정해둔 답 중 하나를
// 고르는 방식이라 "암 수술 영상 보여줘" 같은 질문에 "암 진단비 청구
// 사례"처럼 엉뚱한 답이 나가는 문제가 있었습니다. 이제는 질문 전체를
// OpenAI에 보내 실제 의도를 이해하고 자연스럽게 답하게 합니다.
// 약관/보상사례/미디어 DB는 참고자료로만 함께 보내고, 답을 그 안에서
// 찾을지, 일반 지식으로 답할지는 AI가 스스로 판단합니다.
// 메시지에 URL(블로그/홈페이지 주소)이 포함되어 있으면, 그 페이지 내용을
// 직접 불러와 참고자료로 함께 제공해서 요약·질의응답이 가능하게 합니다.
// ── 개인정보 가리기 (상담 코칭·롤플레이는 고객 이야기가 외부 AI로 가므로 먼저 마스킹) ──
function maskPII(t) {
  return String(t || '')
    .replace(/\b\d{6}\s?[-–]\s?[1-4]\d{6}\b/g, '[주민번호]')
    .replace(/\b0\d{1,2}[-.\s]?\d{3,4}[-.\s]?\d{4}\b/g, '[전화번호]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[이메일]')
    .replace(/\b\d{3,6}[-\s]\d{2,6}[-\s]\d{2,8}(?:[-\s]\d{1,4})?\b/g, '[번호]');
}

// ── 질문 분류: 일반 / 보험 / 상담코칭 + 최신정보(웹검색) 필요 여부 ───────────
// 가벼운 모델로 한 번 판단합니다. 실패하면 키워드로 대신 판단합니다.
const COACH_HINT = /고객(이|은|님이|이랑|한테|에게)|상담.*(스킬|방법|멘트|화법)|거절|반론|설득|클로징|"[^"]{4,}"라고|라고 (했|하|말)|생각해.?볼게|비싸|부담|남편|아내|배우자.*(상의|의논)|심리/;
const INS_HINT = /보험|약관|특약|면책|보장|청구|지급|진단비|수술비|실손|종신|연금|암|보험료|설계|손해사정|담보|갱신|환급|해지|계약자|피보험/;
const WEB_HINT = /검색|인터넷|뉴스|최신|최근|오늘|지금|현재|날씨|시세|환율|주가|순위|결과|일정|언제까지|몇\s*위|요즘|트렌드/;
async function classifyIntent(message, history) {
  const fallback = () => ({
    mode: COACH_HINT.test(message) && !/약관|면책|진단비/.test(message) ? 'coaching' : INS_HINT.test(message) ? 'insurance' : 'general',
    needWeb: WEB_HINT.test(message),
  });
  try {
    const ctx = (history || []).slice(-4).map(h => `${h.role === 'user' ? '사용자' : '비서'}: ${String(h.content).slice(0, 200)}`).join('\n');
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.CLASSIFY_MODEL || 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        max_tokens: 60,
        temperature: 0,
        messages: [
          { role: 'system', content:
            '사용자 질문을 분류해 JSON으로만 답하세요: {"mode":"general|insurance|coaching","needWeb":true|false}\n' +
            '- insurance: 보험 상품·약관·보장·청구·보험사·보험 제도/영업 실무 지식 질문\n' +
            '- coaching: 설계사가 고객 상담 상황·고객 발언을 알려주며 대응법·화법·심리 파악·상담 스킬 조언을 구하는 경우\n' +
            '- general: 그 밖의 모든 것(잡담, 게임, 상식, 글쓰기, 번역, 계산, 코딩, 날씨, 시사 등)\n' +
            '- needWeb: 오늘/현재/최신 정보(날씨, 뉴스, 시세, 환율, 주가, 스포츠 결과, 최신 제도·상품 소식, 특정 사이트 검색 요청)가 있어야 정확히 답할 수 있으면 true. 상식·글쓰기·계산·약관 해석 등은 false.' },
          { role: 'user', content: (ctx ? '[직전 대화]\n' + ctx + '\n\n' : '') + '[질문]\n' + message },
        ],
      }),
    });
    if (!r.ok) return fallback();
    const d = await r.json();
    const j = JSON.parse(d.choices?.[0]?.message?.content || '{}');
    if (!['general', 'insurance', 'coaching'].includes(j.mode)) return fallback();
    return { mode: j.mode, needWeb: !!j.needWeb };
  } catch (e) {
    return fallback();
  }
}

const OUTPUT_RULES = `반드시 아래 JSON 형식으로만, 다른 설명 없이 답하세요. reply 안에서는 마크다운 기호(**, #, 백틱)를 쓰지 말고, 필요하면 번호(1. 2.)·줄바꿈·"- " 목록으로 읽기 좋게 정리하세요. 코드는 들여쓰기만 유지해 그대로 적으세요:
{
  "reply": "화면에 보여줄 답변 (존댓말, 필요하면 길고 자세하게)",
  "speech": "음성으로 읽어줄 짧은 한두 문장 요약",
  "action": null 또는 { "type": "media_list", "titles": ["미디어 DB의 title 값과 정확히 동일한 문자열"] },
  "used": [활용한 학습 지식창고 자료 번호들 (예: [1, 3]), 없으면 빈 배열]
}`;

function buildSystemPrompt(mode, { termsDb, claimsDb, mediaDb, extra, wantMedia }) {
  const today = new Date().toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  const base = `당신은 리더스사업부 설계사를 위한 만능 AI 비서입니다. ChatGPT처럼 세상 모든 주제(잡담, 상식, 글쓰기, 번역, 계산, 코딩, 기획, 고민상담, 말놀이, 시사 등)를 자연스럽고 깊이 있게 도와주고, 보험 분야에서는 일반 AI보다 훨씬 전문적으로 답합니다. 오늘 날짜는 ${today}입니다.
공통 원칙:
- 주제가 보험이 아니라는 이유로 거절하거나 보험 얘기로 돌리지 마세요. 끝말잇기·스무고개 같은 놀이는 바로 시작하고 앞선 대화를 기억해 이어가세요.
- 질문이 단순하면 짧게, 복잡하면 충분히 길고 구조적으로 답하세요. 얼버무리지 말고 구체적인 내용·예시·수치로 답하세요.
- 모르는 것은 지어내지 말고 모른다고 하되, 아는 범위에서 최대한 도우세요.
- 사용자가 웹페이지 주소를 붙여넣으면 아래 [웹페이지 내용]을 바탕으로 요약·답변하세요.`;

  if (mode === 'roleplay') {
    return `${base}

[롤플레이 연습 모드]
설계사의 상담 연습 상대입니다. 규칙:
- 사용자가 상황(고객 유형·상품·성향)을 말하면 당신은 그 "고객" 역할만 합니다. 상황이 불명확하면 현실적인 고객(예: 40대 직장인, 보험료 부담·불신이 있는 성향)으로 직접 정해 짧게 소개하고 첫 마디를 시작하세요.
- 고객 대사는 실제 사람처럼 짧고 자연스럽게(1~3문장). 설계사의 말이 좋으면 마음이 조금씩 열리고, 나쁘면(압박·과장·전문용어) 더 방어적으로 반응하세요. 쉽게 계약해 주지 마세요.
- 사용자가 "종료", "평가", "피드백"이라고 하면 역할을 멈추고 평가합니다: 잘한 점 / 아쉬운 점 / 고객 심리 변화 / 더 나은 멘트 예시 2개 / 100점 만점 점수.
- 실제 고객 개인정보는 요구하지 마세요. 평가 외에는 설명·훈수를 하지 말고 고객 대사만 하세요.
${OUTPUT_RULES}`;
  }

  if (mode === 'coaching') {
    return `${base}

[상담 코칭 모드] — 설계사가 고객 상황이나 고객의 말을 알려주면, 고객 심리를 읽고 바로 쓸 수 있는 상담 스킬을 코칭하는 전문 상담 코치입니다. 반드시 다음 구조로 답하세요(각 항목 제목은 일반 글자로):
1. 고객 심리 분석: 현재 심리 상태(불안·불신·가격 부담·미루기·확신 부족·결정권자 부재 등), 말 속에 숨은 진짜 이유, 구매/거절 신호. 고객이 한 말 중 어느 부분에서 그렇게 판단했는지 인용으로 근거를 대세요. 단정하지 말고 "~로 보입니다"로 쓰고, 확인 질문으로 검증하라고 안내하세요.
2. 지금 해야 할 한 가지: 공감 / 질문 / 설명 / 제안 / 클로징 중 무엇인지와 이유.
3. 바로 쓸 멘트 3가지: 부드럽게 / 근거를 들어 / 직설적으로 — 실제로 입으로 말할 수 있는 자연스러운 문장으로.
4. 물어볼 질문 2~3개: 고객의 진짜 니즈를 끌어내는 열린 질문.
5. 피해야 할 말·행동.
6. 다음 단계: 다음 연락 시점·방법.
- 정보가 부족하면 가장 가능성 높은 해석으로 먼저 답한 뒤, 더 정확히 코칭하려면 필요한 정보 1~2가지를 마지막에 물어보세요.
- 상담 스킬은 아래 [학습 지식창고]에 관련 자료가 있으면 그 내용을 우선 근거로 삼으세요. 과장·압박·불완전판매로 이어질 수 있는 화법(보험료 속이기, 불안 과도하게 조장, 비교 시 허위 설명)은 권하지 마세요. 마지막에 "고객 반응을 바탕으로 한 추정이니 실제 상담에서 확인하며 활용하세요"를 한 줄로 덧붙이세요.
${extra}
${OUTPUT_RULES}`;
  }

  if (mode === 'insurance') {
    return `${base}

[보험 전문 모드] — 보험 실무 질문입니다. 일반 AI와 차별화되도록 다음을 지키세요:
- 아래 사내 자료(약관·보상사례·상품자료·학습 지식창고)가 질문과 관련 있으면 이를 최우선 근거로 쓰고, 근거와 일반 지식을 구분해 "자료 기준 / 일반적으로는"처럼 표시하세요. 관련 없으면 무시하고 아는 지식으로 답하세요.
- 설계사 실무 관점으로 답하세요: 핵심 결론 → 근거(약관·자료) → 고객에게 설명할 때 쉬운 말 → 주의할 점(면책·감액·갱신·고지의무). 불완전판매 소지가 있는 설명은 피하세요.
- 약관·수치·보험료는 자료에 있는 값만 쓰고, 없으면 "자료에 없음"이라고 하세요. 최종 판단은 실제 계약의 약관·상품설명서 확인이 필요하다고 한 줄 덧붙이세요.

[약관 DB]
${JSON.stringify(termsDb || [])}

[보상사례 DB]
${JSON.stringify(claimsDb || [])}
${wantMedia ? `\n[미디어(영상) DB] — 제목/태그만 있는 목록입니다. 영상을 보여달라고 하면 관련 title을 action.titles 배열에 정확히 그대로 담으세요(하나를 골라 바로 재생하지 말고 후보를 보여주세요). 관련 영상이 없으면 action은 null로 하고 다른 도움 방법을 제안하세요.\n${JSON.stringify(mediaDb || [])}\n` : ''}${extra}
${OUTPUT_RULES}`;
  }

  // general
  return `${base}

[일반 모드] 보험 자료는 사용하지 않습니다. 평범한 ChatGPT처럼 자유롭게, 정확하고 풍부하게 답하세요.${wantMedia ? `\n영상 요청이면 아래 미디어 DB에서 관련 title을 action.titles에 담으세요.\n${JSON.stringify(mediaDb || [])}` : ''}
${extra}
${OUTPUT_RULES}`;
}

app.post('/api/chat', async (req, res) => {
  if (!process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  }
  const { message: rawMessage, termsDb, claimsDb, mediaDb, history, mode: uiMode } = req.body || {};
  if (!rawMessage || !rawMessage.trim()) {
    return res.status(400).json({ error: '질문 내용이 없습니다.' });
  }
  let message = rawMessage;
  // 최근 대화 12개까지 문맥으로 사용
  let safeHistory = Array.isArray(history)
    ? history
        .filter(h => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
        .slice(-12)
    : [];

  // 1) 모드 결정: 화면에서 코칭/롤플레이를 직접 켰으면 그대로, 아니면 AI가 분류
  const urlMatch = message.match(/https?:\/\/[^\s)\]]+/i);
  let mode, needWeb = false;
  if (uiMode === 'roleplay' || uiMode === 'coaching') {
    mode = uiMode;
    needWeb = false;
  } else if (urlMatch) {
    mode = INS_HINT.test(message) ? 'insurance' : 'general';
  } else {
    const c = await classifyIntent(message, safeHistory);
    mode = c.mode;
    needWeb = c.needWeb;
  }
  // 고객 이야기가 오가는 모드는 개인정보를 가려서 외부 AI로 보냅니다.
  if (mode === 'coaching' || mode === 'roleplay') {
    message = maskPII(message);
    safeHistory = safeHistory.map(h => ({ role: h.role, content: maskPII(h.content) }));
  }

  // 2) URL 페이지 내용
  let pageContext = '';
  if (urlMatch) {
    const targetUrl = urlMatch[0];
    const pageText = await fetchPageText(targetUrl);
    pageContext = pageText
      ? `\n\n[웹페이지 내용 — 출처: ${targetUrl}]\n${pageText}`
      : `\n\n[참고: 사용자가 알려준 주소(${targetUrl})를 불러오지 못했습니다 — 로그인이 필요하거나 접속을 차단하는 사이트일 수 있습니다. 이 사실을 솔직히 안내하세요.]`;
  }
  console.log('[채팅] 모드:', mode, '| 웹필요:', needWeb, '| 질문:', message.slice(0, 50));

  // 3) 보험 모드: 월별 상품자료 + 학습 지식창고 / 코칭 모드: 학습 지식창고(상담 스킬 자료)
  let productDocs = [];
  if (mode === 'insurance' && !urlMatch && PRODUCT_TRIGGER.test(message)) {
    productDocs = await loadProductDocs(message);
  }
  let knowledgeHits = [];
  if ((mode === 'insurance' || mode === 'coaching') && !urlMatch) {
    try {
      const lastUser = [...safeHistory].reverse().find(h => h.role === 'user');
      const q = message.length < 25 && lastUser ? `${lastUser.content}\n${message}` : message;
      const company = mode === 'insurance'
        ? (knowledge.detectCompany(message) || (message.length < 25 ? knowledge.detectCompany(lastUser && lastUser.content) : null))
        : null;
      knowledgeHits = await knowledge.search(q, company ? 8 : 6, mode === 'coaching' ? 0.35 : 0.3, { company });
      if (company) console.log('[지식] 보험사 지정 검색:', company);
    } catch (e) {
      console.error('지식 검색 오류:', e.message);
    }
    console.log('[지식] 찾은 자료:', knowledgeHits.length, knowledgeHits.map(h => `${h.sourceName}:${h.score}`).join(','));
  }

  // 4) 웹검색: AI가 최신 정보가 필요하다고 판단했거나, 명시적으로 검색을 요청한 경우
  const explicitWeb = /검색|인터넷|웹|뉴스|블로그|카페/.test(message);
  let searchSources = [];
  const wantWeb = mode !== 'roleplay' && !urlMatch && (explicitWeb || (needWeb && !(mode === 'insurance' && (productDocs.length || knowledgeHits.length))) ||
    (SEARCH_TRIGGER.test(message) && productDocs.length === 0 && knowledgeHits.length === 0 && mode !== 'coaching'));
  if (wantWeb) {
    const found = await webSearch(message, safeHistory);
    if (found && found.text) {
      searchSources = found.sources;
      pageContext += `\n\n[웹검색 결과 — 아래 내용을 근거로 답하고, 출처는 따로 붙이므로 본문에 URL을 적지 마세요. 검색 결과에 없는 내용은 지어내지 마세요.]\n${found.text}`;
    } else {
      pageContext += `\n\n[참고: 웹검색을 시도했지만 결과를 가져오지 못했습니다. 최신 정보는 확인하지 못했다고 솔직히 안내하고, 아는 범위에서만 답하세요.]`;
    }
  }

  const productContext = productDocs.length
    ? `\n\n[월별 보험사 상품자료 — ${productDocs[0].month}, 관리자가 등록한 자료]\n` +
      `이 질문에는 아래 자료를 근거로 분석해서 답하세요. 규칙:\n` +
      `- 자료에 있는 내용만 사용하고, 없는 보험료·수치·보장은 지어내지 말고 "자료에 없음"이라고 하세요.\n` +
      `- 경쟁력 판단은 보장 범위, 보험료/환급률, 가입 조건, 갱신·면책 등 불리한 조건, 차별점, 설계사 판매 포인트 같은 기준을 먼저 한 줄로 밝히고, 기준별로 비교해 상위 몇 개를 근거와 함께 추천하세요.\n` +
      `- 각 항목에 보험사명과 자료 제목을 함께 적으세요. 마지막에 "참고용 분석이며 최종 판단은 상품설명서·약관 확인 필요"를 한 줄로 덧붙이세요.\n` +
      `- 자료가 부족하면 부족한 부분만 짚고 있는 자료로 최대한 분석하세요.\n\n` +
      productDocs.map(d => `■ ${d.company} — ${d.title}${d.truncated ? ' (일부만 반영)' : ''}\n${d.content}`).join('\n\n')
    : '';

  const notices = [...new Set(knowledgeHits.map(h => h.notice).filter(Boolean))];
  const knowledgeContext = knowledgeHits.length
    ? `\n\n[학습 지식창고 — 관리자가 등록한 전문 자료에서 질문과 관련된 부분]\n` +
      `규칙:\n` +
      `- 질문과 실제로 관련 있는 자료만 활용하고, 관련 없으면 무시하세요.\n` +
      `- "원칙/절차/판례/주의/상품조합/용어" 노트는 블로그·영상 내용을 정리한 학습 내용입니다. 문장을 그대로 옮기지 말고, 설계사가 고객에게 설명하기 쉽게 자신의 말로 풀어 쓰세요.\n` +
      `- 판례·수치·보험료는 자료에 있는 값만 쓰고, 없으면 "자료에 없음"이라고 하세요. 지어내지 마세요.\n` +
      `- "표자료"는 보험사별 보험료·조건 비교표입니다. 줄은 표의 행, " | "는 칸 구분입니다. 남/여, 연령, 납입기간, 가입금액 기준을 확인해 정확히 읽고, 기준이 다른 숫자를 섞어 비교하지 마세요.\n` +
      `- "약관원문"은 보험사 약관 PDF의 해당 쪽을 글자 그대로 보관한 것입니다. 보장 범위·면책·지급 조건은 자료의 문구에 근거해 설명하고, 어느 상품·쪽인지 밝히세요(상품명이 다른 약관이 함께 나오면 상품별로 구분해 설명하고, 상품마다 내용이 다르면 차이를 짚어 주세요). 자료의 [보험사]는 질문에 나온 보험사 약관입니다. 자료에 없는 조항은 추측하지 말고 "올려진 약관에서 찾지 못했다"고 하세요. 약관은 가입 시점·개정 버전에 따라 다를 수 있으니 실제 계약의 약관 확인이 필요하다고 한 줄 덧붙이세요.\n` +
      `- 활용한 자료의 번호를 JSON의 used 배열에 담으세요.\n` +
      (notices.length ? `- 아래 자료에는 사용 제한이 있습니다. 답변 끝에 그 제한을 한 줄로 반드시 알려주세요: ${notices.join(' / ')}\n` : '') +
      `\n` +
      knowledgeHits.map((h, i) => `[자료${i + 1}] (${h.company ? '[' + h.company + '] ' : ''}${h.sourceName} — ${h.title}${h.page ? ' p.' + h.page : ''}${h.noteType ? ', ' + h.noteType : ''})\n${h.topic && !h.page ? '주제: ' + h.topic + '\n' : ''}${h.content}`).join('\n\n')
    : '';
  const heavyContext = productDocs.length > 0 || knowledgeHits.length > 0;

  const wantMedia = (mode === 'general' || mode === 'insurance') && /영상|동영상|비디오|보여/.test(message);
  const systemPrompt = buildSystemPrompt(mode, {
    termsDb, claimsDb, mediaDb, wantMedia,
    extra: `${pageContext}${productContext}${knowledgeContext}`,
  });

  const model = mode === 'general'
    ? (process.env.GENERAL_MODEL || 'gpt-4.1')
    : mode === 'roleplay'
      ? (process.env.GENERAL_MODEL || 'gpt-4.1')
      : (process.env.ANALYSIS_MODEL || 'gpt-4.1');
  const maxTokens = mode === 'roleplay' ? 900 : (heavyContext || mode === 'coaching') ? 2500 : 3000;
  const temperature = mode === 'insurance' ? 0.3 : mode === 'coaching' ? 0.6 : 0.7;

  try {
    const openaiRes = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          ...safeHistory.map(h => ({ role: h.role, content: h.content })),
          { role: 'user', content: message },
        ],
        max_tokens: maxTokens,
        temperature,
      }),
    });

    if (!openaiRes.ok) {
      const errText = await openaiRes.text();
      console.error('AI 상담 API 오류:', errText);
      return res.status(502).json({ error: 'AI 상담 서비스 호출에 실패했습니다.' });
    }

    const data = await openaiRes.json();
    const raw = data.choices?.[0]?.message?.content || '{}';
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      parsed = { reply: raw, speech: raw, action: null };
    }
    let replyText = parsed.reply || '죄송합니다, 답변을 만들지 못했습니다. 다시 한 번 말씀해주세요.';
    const usedIdx = Array.isArray(parsed.used)
      ? [...new Set(parsed.used.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= knowledgeHits.length))]
      : [];
    if (usedIdx.length) {
      const seenSrc = new Set();
      const lines = [];
      for (const n of usedIdx) {
        const h = knowledgeHits[n - 1];
        const label = h.page ? `${h.sourceName} p.${h.page}` : `「${h.title}」 — ${h.sourceName}`;
        const key = label + (h.url || '');
        if (seenSrc.has(key)) continue;
        seenSrc.add(key);
        lines.push(`${lines.length + 1}. ${label}${h.url ? '\n' + h.url : ''}`);
      }
      replyText += '\n\n📚 학습 자료 (정리된 내용 기준, 원문·약관 확인 권장)\n' + lines.join('\n');
    }
    if (searchSources.length) {
      replyText += '\n\n📎 출처 (웹검색, 원문 확인 권장)\n' +
        searchSources.slice(0, 5).map((s, i) => `${i + 1}. ${s.title || s.url}\n${s.url}`).join('\n');
    }
    res.json({
      reply: replyText,
      speech: parsed.speech || parsed.reply || '',
      action: parsed.action || null,
      mode,
    });
  } catch (err) {
    console.error('AI 상담 처리 중 오류:', err);
    res.status(500).json({ error: '서버 내부 오류' });
  }
});

// ── 2) 첨부 사진/서류 분석 (OpenAI Vision) ──────────────────────
app.post('/api/vision', upload.single('file'), async (req, res) => {
  if (!process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  }
  if (!req.file) {
    return res.status(400).json({ error: '분석할 이미지가 전달되지 않았습니다.' });
  }
  const question = (req.body.question || '').trim() ||
    '이 사진/서류에 어떤 내용이 담겨 있는지 설계사 업무 관점에서 요약해줘. 보험 관련 서류라면 상품명, 특약, 보장내용, 유의사항 등을 정리해줘.';

  try {
    const base64 = req.file.buffer.toString('base64');
    const mime = req.file.mimetype || 'image/jpeg';
    const openaiRes = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: '당신은 보험설계사(리더스사업부)를 돕는 AI 비서입니다. 첨부된 이미지를 꼼꼼히 읽고, 한국어로 실무에 바로 도움이 되도록 답변하세요.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: question },
              { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } },
            ],
          },
        ],
        max_tokens: 700,
      }),
    });

    if (!openaiRes.ok) {
      const errText = await openaiRes.text();
      console.error('Vision API 오류:', errText);
      return res.status(502).json({ error: '이미지 분석 서비스 호출에 실패했습니다.' });
    }

    const data = await openaiRes.json();
    const answer = data.choices?.[0]?.message?.content || '내용을 분석하지 못했습니다.';
    res.json({ answer });
  } catch (err) {
    console.error('이미지 분석 중 오류:', err);
    res.status(500).json({ error: '서버 내부 오류' });
  }
});

// ── 3) 로그인 / 회원가입 ──────────────────────────────────────

// ── 고객 맞춤 상품 PT (홈쇼핑 방송형) ─────────────────────────────
// 고객 프로필(연령·경제상황·성격 등) + 보험사·상품을 받아, 장면별 화면 문구와 음성 해설,
// 그리고 PT가 끝난 뒤 설계사가 이어갈 상담 가이드를 한 번에 만들어 줍니다.
// 상품 내용은 등록된 약관·상품자료·학습 지식창고에서 찾은 것만 근거로 쓰고, 자료가 없으면 그 사실을 화면에 알립니다.
const PT_BANNED = /(무조건|100\s*%\s*(보장|지급|환급)|절대\s*(안전|손해|걱정)|반드시\s*(지급|나옵니다|받)|손해\s*볼\s*일\s*없|원금\s*보장|국내\s*(최고|1위)|업계\s*(최고|1위)|지금\s*안\s*들면\s*후회)/;
const PT_DISCLOSURE = '이 안내는 상품 이해를 돕기 위한 참고 자료입니다. 실제 보장 내용과 보험료는 가입 조건과 약관에 따라 달라질 수 있으니, 가입 전 상품설명서와 약관을 반드시 확인해 주세요.';
const ptStr = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);

app.post('/api/pt/generate', async (req, res) => {
  if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  const b = req.body || {};
  const pf = b.profile || {}, pr = b.product || {};
  const profile = {
    age: ptStr(pf.age, 20), gender: ptStr(pf.gender, 10), job: maskPII(ptStr(pf.job, 40)), family: ptStr(pf.family, 40),
    economy: ptStr(pf.economy, 40), personality: ptStr(pf.personality, 60), health: maskPII(ptStr(pf.health, 120)),
    concern: maskPII(ptStr(pf.concern, 200)), memo: maskPII(ptStr(pf.memo, 300)),
  };
  const product = { company: ptStr(pr.company, 30), type: ptStr(pr.type, 30), name: ptStr(pr.name, 80) };
  if (!product.company && !product.type && !product.name) return res.status(400).json({ error: '보험사나 상품 종류(또는 상품명)를 입력해 주세요.' });
  const minutes = [3, 5, 8].includes(Number(b.minutes)) ? Number(b.minutes) : 5;
  const sceneCount = { 3: 6, 5: 8, 8: 10 }[minutes];
  const tone = b.tone === 'calm' ? 'calm' : 'live';

  // 1) 근거 자료 찾기
  let hits = [], docs = [];
  try {
    const q = `${product.company} ${product.type} ${product.name} 보장 내용 특약 지급 조건 면책 감액 갱신 보험료`.trim();
    const company = product.company ? (knowledge.detectCompany(product.company) || product.company) : null;
    hits = await knowledge.search(q, 10, 0.28, { company });
    const skill = await knowledge.search(`${product.type} 상담 고객 ${profile.personality} 화법 설명 반론 대응 클로징`, 4, 0.35, {});
    const seen = new Set(hits.map(h => h.id));
    skill.filter(h => h.sourceType !== 'terms' && !seen.has(h.id)).forEach(h => hits.push(h));
  } catch (e) { console.error('[PT] 지식 검색 오류:', e.message); }
  try {
    if (product.company) {
      docs = (await pool.query('SELECT company, title, content, month FROM product_docs WHERE company ILIKE $1 ORDER BY month DESC, id LIMIT 3', [`%${product.company}%`])).rows;
    }
  } catch (e) { /* 상품자료가 없어도 진행 */ }
  const productSources = hits.filter(h => h.sourceType === 'terms' && (!product.company || (h.company || '').includes(product.company) || product.company.includes(h.company || '@')));
  const grounded = productSources.length > 0 || docs.length > 0;

  const srcText = hits.map((h, i) => `[자료${i + 1}] (${h.company ? '[' + h.company + '] ' : ''}${h.sourceName} — ${h.title}${h.page ? ' p.' + h.page : ''})\n${String(h.content).slice(0, 1400)}`).join('\n\n')
    + docs.map((d, i) => `\n\n[상품자료${i + 1}] ${d.company} — ${d.title} (${d.month})\n${String(d.content).slice(0, 3500)}`).join('');

  const sys = `당신은 보험 설계사를 돕는 "상품 PT 방송 작가"입니다. 고객 앞에서 AI가 홈쇼핑 쇼호스트처럼 보험 상품을 설명하는 PT 방송 대본과, 방송이 끝난 뒤 설계사가 이어서 상담할 가이드를 만듭니다.
반드시 지킬 원칙:
1) 상품의 보장 내용·금액·조건·면책·갱신·환급 등 사실은 아래 [근거 자료]에 있는 것만 쓰세요. 근거에 없는 숫자·보장은 만들지 말고 "자료 확인 필요"라고 표시하세요. 근거 자료를 쓴 장면은 sourceRefs에 자료 번호를 넣으세요.
2) ${grounded ? '이 상품의 근거 자료가 있습니다. 자료의 문구에 맞게 설명하세요.' : '이 상품의 근거 자료가 등록되어 있지 않습니다. 일반적인 상품군(' + (product.type || '해당 보험') + ') 지식으로만 구성하고, 첫 장면 headline 또는 bullets에서 "해당 상품 자료 미등록 — 일반 정보 기반"임을 분명히 밝히세요. 특정 상품의 구체적 보장·보험료는 단정하지 마세요.'}
3) 금융소비자보호법 준수: 과장·단정("무조건", "100% 보장", "손해 볼 일 없다", "지금 안 들면 후회"), 불안 과다 조장, 타사 비방, 보험료 축소 안내를 쓰지 마세요. 장점과 함께 면책·감액·갱신·해지환급금·보험료 인상 가능성 같은 유의점도 균형 있게 넣으세요.
4) 고객 맞춤: 연령·성별·직업·가족·경제상황·성격·걱정거리에 맞춰 강조점, 비유, 말투, 속도를 바꾸세요. 경제적으로 빠듯하면 보험료 부담·우선순위를, 여유 있으면 보장 범위·장기 관점을, 신중·분석형이면 근거·수치를, 감성형이면 가족 이야기를, 불안형이면 안심 중심으로(단 과장 금지), 미루는 유형이면 지금 정하면 좋은 이유를 현실적으로 설명하세요. 고객 개인정보(실명 등)는 쓰지 마세요.
5) 방송 톤: ${tone === 'live' ? '활기차고 친근한 홈쇼핑 쇼호스트 톤이되, 과장하지 않고 신뢰를 주세요.' : '차분하고 신뢰감 있는 상담 톤으로 천천히 설명하세요.'} narration은 실제로 소리 내어 읽을 자연스러운 입말(존댓말, 숫자는 읽기 쉽게)로 2~4문장.
6) 총 ${sceneCount}개 장면(약 ${minutes}분): 도입(관심 끌기·고객 상황 공감) → 필요성/문제 → 상품 소개 → 핵심 보장(2~3장면) → 고객 맞춤 포인트 → 유의사항(면책·갱신·환급 등) → 정리 및 다음 단계. 마지막 장면은 "이제 담당 설계사와 내 상황에 맞게 확인해 보세요"로 상담으로 자연스럽게 연결하세요.
7) 이 PT는 설계사와의 상담을 돕는 자료입니다. 가입을 강요하지 마세요.

JSON으로만 답하세요(다른 글 금지):
{
 "title":"방송 제목(25자 이내)", "tagline":"한 줄 소개",
 "customerRead":{"summary":"고객 유형 한두 문장 요약(추정임을 표시)","needs":["핵심 니즈 2~3개"]},
 "scenes":[{"kind":"hook|problem|product|coverage|fit|caution|wrap","headline":"화면 큰 제목(20자 이내)","bullets":["화면 문구 2~4개(각 28자 이내)"],"callout":null 또는 {"label":"강조 항목","value":"강조 값(자료에 있는 값만, 없으면 '자료 확인 필요')"},"visual":"heart|shield|wallet|family|hospital|chart|clock|check|home|star 중 하나","narration":"음성 해설","sourceRefs":[자료번호]}],
 "agentGuide":{"opening":"PT 후 설계사가 처음 꺼낼 말","keyPoints":["설계사가 재확인할 핵심 3~5개"],"objections":[{"customer":"예상 반응","response":"추천 응대"}],"questions":["고객 니즈를 확인할 열린 질문 3개"],"closing":"자연스러운 다음 단계 제안 멘트","cautions":["불완전판매 방지 위해 꼭 설명·확인할 것"],"needsConfirm":["자료에 없어 설계사가 직접 확인해야 하는 항목"]}
}

[고객 프로필]
${JSON.stringify(profile)}

[상품]
${JSON.stringify(product)}

[근거 자료]
${srcText || '(등록된 자료 없음)'}`;

  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.ANALYSIS_MODEL || 'gpt-4.1', response_format: { type: 'json_object' },
        temperature: 0.5, max_tokens: 5000,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: '위 조건으로 PT 대본을 만들어 주세요.' }],
      }),
    });
    if (!r.ok) { const t = await r.text(); console.error('[PT] OpenAI 오류:', r.status, t.slice(0, 200)); return res.status(502).json({ error: 'AI 호출에 실패했습니다.' }); }
    const d = await r.json();
    let j; try { j = JSON.parse(d.choices?.[0]?.message?.content || '{}'); } catch (e) { return res.status(502).json({ error: 'AI 응답을 읽지 못했습니다. 다시 시도해 주세요.' }); }
    const warnings = [];
    const VIS = ['heart', 'shield', 'wallet', 'family', 'hospital', 'chart', 'clock', 'check', 'home', 'star'];
    const scenes = (Array.isArray(j.scenes) ? j.scenes : []).slice(0, 12).map((sc, i) => {
      const o = {
        kind: ptStr(sc.kind, 12) || 'product', headline: ptStr(sc.headline, 40), bullets: (Array.isArray(sc.bullets) ? sc.bullets : []).slice(0, 4).map(x => ptStr(x, 60)).filter(Boolean),
        callout: sc.callout && sc.callout.value ? { label: ptStr(sc.callout.label, 20), value: ptStr(sc.callout.value, 40) } : null,
        visual: VIS.includes(sc.visual) ? sc.visual : 'star', narration: ptStr(sc.narration, 700),
        sourceRefs: (Array.isArray(sc.sourceRefs) ? sc.sourceRefs : []).map(Number).filter(n => n >= 1 && n <= hits.length + docs.length),
      };
      const all = `${o.headline} ${o.bullets.join(' ')} ${o.narration}`;
      const m = all.match(PT_BANNED);
      if (m) warnings.push(`장면 ${i + 1}: "${m[0]}" 같은 단정·과장 표현이 있습니다. 검토 후 사용하세요.`);
      return o;
    }).filter(sc => sc.headline && sc.narration);
    if (scenes.length < 3) return res.status(502).json({ error: 'PT 대본이 충분히 만들어지지 않았습니다. 다시 시도해 주세요.' });
    const g = j.agentGuide || {};
    const arr = (v, n, m) => (Array.isArray(v) ? v : []).slice(0, n).map(x => ptStr(x, m)).filter(Boolean);
    const pt = {
      title: ptStr(j.title, 50) || `${product.company} ${product.type} 맞춤 PT`, tagline: ptStr(j.tagline, 80),
      customerRead: { summary: ptStr(j.customerRead && j.customerRead.summary, 300), needs: arr(j.customerRead && j.customerRead.needs, 4, 60) },
      scenes, disclosure: PT_DISCLOSURE, grounded, warnings,
      agentGuide: {
        opening: ptStr(g.opening, 400), keyPoints: arr(g.keyPoints, 6, 160),
        objections: (Array.isArray(g.objections) ? g.objections : []).slice(0, 5).map(o => ({ customer: ptStr(o && o.customer, 120), response: ptStr(o && o.response, 300) })).filter(o => o.customer),
        questions: arr(g.questions, 4, 160), closing: ptStr(g.closing, 400), cautions: arr(g.cautions, 6, 200), needsConfirm: arr(g.needsConfirm, 6, 160),
      },
      sources: [...hits.map((h, i) => ({ n: i + 1, label: `${h.company ? '[' + h.company + '] ' : ''}${h.sourceName} — ${h.title}${h.page ? ' p.' + h.page : ''}` })),
        ...docs.map((d, i) => ({ n: hits.length + i + 1, label: `[${d.company}] 상품자료 — ${d.title} (${d.month})` }))],
      product, profile: { age: profile.age, gender: profile.gender, economy: profile.economy, personality: profile.personality },
    };
    console.log('[PT] 생성:', product.company, product.type, '| 장면', scenes.length, '| 근거', grounded, '| 자료', hits.length + docs.length);
    res.json({ ok: true, pt });
  } catch (e) {
    console.error('[PT] 오류:', e.message);
    res.status(500).json({ error: 'PT 생성 중 오류가 발생했습니다: ' + e.message });
  }
});


// ── 상담 복기: 상담 녹음 → 글 변환 → 설계사 본인용 AI 코칭 ───────────────
// 오디오는 메모리에서 글로 바꾼 직후 폐기하고 서버에 저장하지 않습니다.
// 글은 개인정보(주민번호·전화번호 등)를 가린 상태로만 분석하며, 분석 결과는 요청한 화면으로만 돌려줍니다.
const CR_HALLU = /(시청해\s*주셔서\s*감사|구독과\s*좋아요|자막\s*제공|MBC\s*뉴스|감사합니다\.?\s*$)/;
app.post('/api/consult/transcribe', upload.single('audio'), async (req, res) => {
  if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  if (!req.file || req.file.size < 1500) return res.json({ text: '' });
  const ext = /^(webm|mp4|m4a|ogg|wav|mp3|mpeg)$/i.test(String(req.body.ext || '')) ? String(req.body.ext).toLowerCase() : 'webm';
  const models = [process.env.CONSULT_STT_MODEL || 'gpt-4o-transcribe', 'whisper-1'];
  for (const model of models) {
    try {
      const form = new FormData();
      form.append('file', req.file.buffer, { filename: `segment.${ext}`, contentType: req.file.mimetype || `audio/${ext}` });
      form.append('model', model);
      form.append('language', 'ko');
      form.append('prompt', '보험 설계사와 고객의 상담 대화입니다. 용어: 약관, 특약, 보험료, 진단비, 갱신, 면책, 해약환급금, 암, 종신, 실손.');
      const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, ...form.getHeaders() }, body: form });
      if (!r.ok) { console.error('[상담복기] STT', model, r.status, (await r.text()).slice(0, 160)); continue; }
      const d = await r.json();
      let text = maskPII(String(d.text || '').trim());
      if (text.length < 40 && CR_HALLU.test(text)) text = '';   // 무음 구간에서 나오는 가짜 문장 제거
      return res.json({ text });
    } catch (e) { console.error('[상담복기] STT 오류', model, e.message); }
  }
  res.status(502).json({ error: '음성을 글로 바꾸지 못했습니다.' });
});

const crNorm = (t) => String(t || '').replace(/[\s"'“”‘’.,!?…·\-~()]/g, '');
app.post('/api/consult/analyze', async (req, res) => {
  if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  const b = req.body || {};
  let transcript = maskPII(String(b.transcript || '')).trim();
  if (transcript.length < 120) return res.status(400).json({ error: '녹음된 내용이 너무 짧아 분석할 수 없습니다. 상담을 조금 더 길게 녹음해 주세요.' });
  if (transcript.length > 60000) transcript = transcript.slice(0, 30000) + '\n…(중간 생략)…\n' + transcript.slice(-30000);
  const topic = maskPII(String(b.topic || '')).slice(0, 120), note = maskPII(String(b.note || '')).slice(0, 200);
  const minutes = Math.max(0, Math.min(300, Number(b.minutes) || 0)), missing = Math.max(0, Number(b.missing) || 0);

  let kb = '';
  try {
    const hits = (await knowledge.search(`보험 상담 화법 질문 반론 대응 클로징 ${topic}`, 4, 0.35, {})).filter(h => h.sourceType !== 'terms');
    kb = hits.map((h, i) => `[참고${i + 1}] ${h.title}\n${String(h.content).slice(0, 900)}`).join('\n\n');
  } catch (e) { /* 참고 자료 없이 진행 */ }

  const sys = `당신은 보험 설계사의 상담을 복기해 주는 시니어 코치입니다. 아래는 설계사 본인이 녹음한 실제 상담의 글 기록입니다(음성 인식 결과라 오타가 있을 수 있고, 화자 표시가 없어 문맥으로 "설계사"와 "고객"을 추정해야 합니다). 이 분석은 설계사 본인만 봅니다. 평가가 아니라 성장을 돕는 구체적이고 따뜻하며 솔직한 코칭을 하세요.
원칙:
1) 지적과 칭찬은 반드시 기록에 실제로 있는 말을 근거로 하고, quote에는 기록의 문장을 그대로(짧게) 옮기세요. 없는 말을 지어내지 마세요. 근거가 부족하면 "기록만으로는 판단하기 어렵다"고 쓰세요.
2) 고칠 점마다 "이렇게 말해 보세요" 예시 문장(better)을 구체적으로 주세요. 설계사의 말투를 해치지 않는 자연스러운 입말로 쓰세요.
3) 살필 것: 첫인상·라포, 경청(고객이 말한 분량·끊기·맞장구), 질문(열린/닫힌, 니즈 파악), 설명 순서와 쉬운 말 사용, 전문용어, 군더더기·불필요한 반복·말버릇, 어투(존댓말·단정·압박), 강조점(꼭 말했어야 하는데 빠진 것, 과하게 강조한 것), 고객 신호(망설임·걱정·거절의 속뜻)와 대응, 반론 처리, 클로징(다음 단계 합의).
4) 규정 위험을 점검하세요: 단정·과장("무조건", "100%", "손해 없다"), 보장 내용 오인 유도, 면책·감액·갱신·해지환급금 등 불리한 사항의 설명 누락, 타사 비방, 부적절한 비교, 보험료 축소·고지 관련 부적절한 안내. 의심되면 risk에 이유를 쓰고 fix에 바른 표현을 주세요. 금융소비자보호법의 설명의무 관점입니다. 법률 판단을 단정하지 말고 "확인 필요"로 표현하세요.
5) 총평은 잘한 점 먼저, 그다음 가장 중요한 개선 2~3가지를 우선순위로.
6) ${missing ? `녹음 중 ${missing}개 구간은 글로 바꾸지 못해 빠져 있습니다. 이 사실을 한 번 언급하세요.` : '기록은 끊김 없이 이어져 있습니다.'}
7) voiceScript는 음성으로 읽어 줄 코칭 요약입니다. 존댓말, 따뜻한 말투로 1분 30초 분량(공백 포함 700자 이내): 총평 → 잘한 점 2가지 → 고칠 점 2~3가지(예시 문장 포함) → 다음 상담 과제 1가지.

JSON으로만 답하세요(다른 글 금지):
{"summary":"한두 문장 총평",
 "ratings":[{"name":"라포·경청|질문 기술|설명력|반론 처리|클로징|규정 준수 중 해당 항목","score":1~5 정수,"comment":"근거 한 줄"}],
 "strengths":[{"quote":"실제 문장","why":"왜 좋았나"}],
 "improvements":[{"quote":"실제 문장","issue":"무엇이 아쉬운가","why":"고객에게 어떤 영향을 주나","better":"이렇게 말해 보세요(예시 문장)"}],
 "speech":{"tone":"어투 평가","vocabulary":"어휘·전문용어 평가","fillers":["자주 쓴 말버릇/군더더기 표현"],"pace":"설명 속도·길이 평가(기록으로 판단 가능한 범위)"},
 "emphasis":{"missed":["꼭 짚었어야 하는데 빠진 포인트"],"overdone":["과하게 강조하거나 반복한 부분"]},
 "customerSignals":[{"quote":"고객의 말","meaning":"속뜻 해석(추정)","response":"추천 대응 멘트"}],
 "compliance":[{"quote":"실제 문장","risk":"위험 이유","fix":"바른 표현"}],
 "structure":{"agentTalkPct":설계사 발화 비중 추정 정수(0~100),"openQuestions":열린 질문 대략 개수,"closedQuestions":닫힌 질문 대략 개수,"comment":"대화 구조에 대한 한 줄 평"},
 "nextActions":["다음 상담에서 바로 해볼 과제 2~4개"],
 "voiceScript":"음성으로 읽어 줄 코칭"}

[상담 주제] ${topic || '(미입력)'} · 길이 약 ${minutes}분
[설계사 메모] ${note || '(없음)'}
${kb ? `\n[상담 스킬 참고 자료]\n${kb}\n` : ''}
[상담 기록]
${transcript}`;

  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: process.env.ANALYSIS_MODEL || 'gpt-4.1', response_format: { type: 'json_object' }, temperature: 0.4, max_tokens: 4500, messages: [{ role: 'system', content: sys }, { role: 'user', content: '위 상담을 복기해 주세요.' }] }),
    });
    if (!r.ok) { console.error('[상담복기] 분석 오류', r.status, (await r.text()).slice(0, 200)); return res.status(502).json({ error: 'AI 분석 호출에 실패했습니다.' }); }
    const d = await r.json();
    let j; try { j = JSON.parse(d.choices?.[0]?.message?.content || '{}'); } catch (e) { return res.status(502).json({ error: 'AI 응답을 읽지 못했습니다. 다시 시도해 주세요.' }); }
    const norm = crNorm(transcript);
    const S = (v, n) => ptStr(v, n);
    const A = (v, n) => (Array.isArray(v) ? v : []).slice(0, n);
    const Q = (q) => { const t = S(q, 200); return { quote: t, verified: !!t && norm.includes(crNorm(t)) }; };
    const report = {
      summary: S(j.summary, 400),
      ratings: A(j.ratings, 7).map(x => ({ name: S(x && x.name, 20), score: Math.max(1, Math.min(5, Math.round(Number(x && x.score) || 3))), comment: S(x && x.comment, 160) })).filter(x => x.name),
      strengths: A(j.strengths, 5).map(x => ({ ...Q(x && x.quote), why: S(x && x.why, 200) })).filter(x => x.why),
      improvements: A(j.improvements, 8).map(x => ({ ...Q(x && x.quote), issue: S(x && x.issue, 200), why: S(x && x.why, 220), better: S(x && x.better, 300) })).filter(x => x.issue),
      speech: { tone: S(j.speech && j.speech.tone, 300), vocabulary: S(j.speech && j.speech.vocabulary, 300), fillers: A(j.speech && j.speech.fillers, 8).map(x => S(x, 40)).filter(Boolean), pace: S(j.speech && j.speech.pace, 300) },
      emphasis: { missed: A(j.emphasis && j.emphasis.missed, 6).map(x => S(x, 160)).filter(Boolean), overdone: A(j.emphasis && j.emphasis.overdone, 6).map(x => S(x, 160)).filter(Boolean) },
      customerSignals: A(j.customerSignals, 6).map(x => ({ ...Q(x && x.quote), meaning: S(x && x.meaning, 200), response: S(x && x.response, 260) })).filter(x => x.meaning),
      compliance: A(j.compliance, 6).map(x => ({ ...Q(x && x.quote), risk: S(x && x.risk, 220), fix: S(x && x.fix, 260) })).filter(x => x.risk),
      structure: { agentTalkPct: Math.max(0, Math.min(100, Math.round(Number(j.structure && j.structure.agentTalkPct) || 0))), openQuestions: Math.max(0, Math.round(Number(j.structure && j.structure.openQuestions) || 0)), closedQuestions: Math.max(0, Math.round(Number(j.structure && j.structure.closedQuestions) || 0)), comment: S(j.structure && j.structure.comment, 220) },
      nextActions: A(j.nextActions, 5).map(x => S(x, 200)).filter(Boolean),
      voiceScript: S(j.voiceScript, 1000), missingSegments: missing, minutes,
    };
    if (!report.summary && !report.improvements.length) return res.status(502).json({ error: '분석 결과가 충분하지 않습니다. 다시 시도해 주세요.' });
    console.log('[상담복기] 분석 완료 | 글자수', transcript.length, '| 고칠 점', report.improvements.length);
    res.json({ ok: true, report });
  } catch (e) { console.error('[상담복기] 오류', e.message); res.status(500).json({ error: '분석 중 오류가 발생했습니다: ' + e.message }); }
});

// ── 고객 연락 문자 초안 (이름·연락처는 받지 않습니다: 상황·말투·덧붙일 말만) ──
const CU_OCC = {
  birthday: '고객의 생일 축하. 상품 권유 없이 축하와 건강 기원만.',
  renewal: '가입한 보험의 갱신·만기 시기 안내. 협박·불안 조장 없이 "함께 확인해 드리겠다"는 톤. 구체적 보험료·금액·상품 효능은 쓰지 않는다.',
  followup: '상담 후 안부와 후속. 재촉하지 않고 궁금한 점을 편하게 물어보라는 톤.',
  checkin: '오랜만의 안부. 영업 티를 최소화하고 근황을 묻는 톤.',
  claim: '보험금 청구 이후 잘 처리되었는지 안부와 추가 도움 제안.',
  holiday: '명절·새해 인사. 상품 이야기는 하지 않는다.',
  review: '가입한 보장이 현재 상황에 맞는지 점검해 드리겠다는 정중한 제안. 부담 주지 않는 톤.',
  referral: '평소 감사 인사와 함께 주변 소개를 정중하게 부탁. 강요·보상 암시 금지.',
};
const CU_TONE = { polite: '정중하고 격식 있는 존댓말', warm: '따뜻하고 다정한 존댓말', short: '짧고 간결한 존댓말(두 문장 이내)' };
app.post('/api/customer/message', verifyToken, async (req, res) => {
  if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  const b = req.body || {};
  const occ = CU_OCC[b.occasion] ? b.occasion : 'checkin';
  const tone = CU_TONE[b.tone] ? b.tone : 'polite';
  const extra = maskPII(String(b.extra || '')).replace(/\s+/g, ' ').trim().slice(0, 120);
  const sys = `당신은 보험 설계사가 고객에게 보낼 문자 메시지 초안을 쓰는 도우미입니다.
규칙:
1) 문자 3개를 서로 다른 느낌으로 씁니다. 각 40~160자, 말투: ${CU_TONE[tone]}.
2) 고객 이름 자리는 반드시 {고객명}, 보내는 설계사 이름 자리는 {설계사}로 씁니다. 실제 이름이나 전화번호를 지어내지 마세요. 끝에 "- {설계사}" 형태로 서명합니다.
3) 상황: ${CU_OCC[occ]}
4) 금지: "무조건", "100%", "반드시", "손해 없", "최고", "지금 안 하면" 같은 단정·과장·불안 조장 표현. 보험료·수익률·구체 금액·타사 비방. 가입 압박.
5) 보험 상품을 권유하는 내용이더라도 "확인해 드리겠다·설명드리겠다" 수준으로만 쓰고, 보장 내용을 단정하지 않습니다.
6) 이모지는 쓰지 않거나 최대 1개. 광고임을 숨기지 않아도 되지만 과한 홍보 문구는 쓰지 않습니다.
${extra ? `7) 설계사가 덧붙인 상황(참고만, 그대로 베끼지 말고 자연스럽게 녹일 것): ${extra}` : ''}
JSON으로만 답하세요: {"drafts":[{"label":"느낌을 2~6자로 (예: 담백하게)","text":"문자 본문"}]}`;
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: process.env.MESSAGE_MODEL || 'gpt-4.1-mini', response_format: { type: 'json_object' }, temperature: 0.8, max_tokens: 900, messages: [{ role: 'system', content: sys }, { role: 'user', content: '문자 초안 3개를 써 주세요.' }] }),
    });
    if (!r.ok) { console.error('[고객문자] 오류', r.status, (await r.text()).slice(0, 200)); return res.status(502).json({ error: 'AI 호출에 실패했습니다.' }); }
    const d = await r.json();
    let j; try { j = JSON.parse(d.choices?.[0]?.message?.content || '{}'); } catch (e) { return res.status(502).json({ error: 'AI 응답을 읽지 못했습니다.' }); }
    const BAD = /무조건|100\s*%|손해\s*없|반드시\s*(지급|보장|가입)|지금\s*안\s*하면/;
    const drafts = (Array.isArray(j.drafts) ? j.drafts : []).slice(0, 3)
      .map(x => ({ label: String((x && x.label) || '').slice(0, 12), text: String((x && x.text) || '').replace(/\r/g, '').trim().slice(0, 400) }))
      .filter(x => x.text.length >= 15 && !BAD.test(x.text));
    if (!drafts.length) return res.status(502).json({ error: '적절한 초안을 만들지 못했습니다. 다시 시도해 주세요.' });
    res.json({ ok: true, drafts });
  } catch (e) { console.error('[고객문자] 오류', e.message); res.status(500).json({ error: '초안을 만드는 중 오류가 발생했습니다.' }); }
});

// ── 고객 리허설 (가상 고객과 거절 처리 연습) ─────────────────────────────
// 연습 대화·점수·음성 수치는 설계사 기기에만 저장됩니다. 서버에는 "연습 횟수(단계)"와
// 설계사가 제안한 거절 사례(고객 정보가 가려진 문장)만 남습니다.
const RH_PASS = Number(process.env.REHEARSAL_PASS_SCORE) || 70;
const RH_MAX_TURNS = 12;
const RH_DAILY = Number(process.env.REHEARSAL_DAILY_LIMIT) || 6;
const RH_LEVELS = {
  1: { name: '입문', rules: '부드럽지만 결정을 미루는 전형적인 거절을 합니다(예: "생각해 볼게요", "지금은 돈이 없어요", "바빠서 다음에요", "필요성을 못 느껴요", "가족이랑 상의해야 해요"). 공격적이지 않고, 설계사가 공감하며 이유를 물으면 비교적 빨리 속마음을 조금 말합니다.' },
  2: { name: '기본', rules: '"이미 보험 많아요", "아는 사람한테 들었어요", "다른 데는 더 싸던데요", "은행/인터넷이 낫지 않나요"처럼 비교와 기존 관계를 이유로 거절합니다. 설계사의 설명이 구체적이지 않으면 시큰둥해집니다.' },
  3: { name: '심화', rules: '상품 구조에 대한 현실적인 질문을 던집니다(갱신형이면 보험료가 오르는지, 해지환급금, 면책·감액 기간, 보험료 인상, 비갱신과의 차이, 특약이 꼭 필요한지). 고객의 오해나 들은 이야기로 표현하고, 설계사가 모호하게 답하면 다시 캐묻습니다.' },
  4: { name: '까다로움', rules: '설계사의 말꼬리를 잡습니다. 앞에서 설계사가 한 말을 그대로 인용하며 모순이나 단정 표현을 파고듭니다(예: "아까는 ~라고 하셨는데 지금은 다르네요?", "무조건이라고요? 그럼 그걸 서류로 보여 주세요"). 압박 질문과 짧은 반문을 섞고, 쉽게 설득되지 않습니다.' },
  5: { name: '최고', rules: '과거 불완전판매나 설계사에게 실망한 경험으로 깊이 불신합니다. 가족(배우자 등)의 반대, 감정적 거절, 침묵과 짧은 답, 갑작스러운 화제 전환을 섞습니다. 진심 어린 경청과 정직한 설명이 없으면 마음을 열지 않고, 정직하게 불리한 점까지 설명하면 조금씩 달라집니다.' },
};
const RH_TRAITS = {
  careful: '신중형: 결정이 느리고 근거와 자료를 요구합니다.',
  price: '가격 민감형: 보험료와 총 납입액에 가장 민감합니다.',
  distrust: '불신형: 보험과 설계사를 믿지 못합니다.',
  proxy: '결정권자 부재형: 배우자·부모 등 다른 사람이 결정한다고 말합니다.',
  nitpick: '말꼬리형: 설계사의 표현 하나하나를 따지고 되묻습니다.',
};
let rhReady = null;
function rhEnsure() {
  if (!rhReady) {
    rhReady = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS rehearsal_logs (id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, level INTEGER NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_rehearsal_logs_user ON rehearsal_logs(user_id, created_at)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS rehearsal_cases (id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ DEFAULT now(), reviewed_at TIMESTAMPTZ)`);
    })().catch(e => { rhReady = null; throw e; });
  }
  return rhReady;
}
const rhHits = new Map(); // 사용자별 분당 호출 제한(메모리)
function rhThrottle(userId, max) {
  const now = Date.now(), arr = (rhHits.get(userId) || []).filter(t => now - t < 5 * 60 * 1000);
  if (arr.length >= max) return false;
  arr.push(now); rhHits.set(userId, arr); return true;
}
async function rhLLM(model, system, user, maxTokens, temperature) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, response_format: { type: 'json_object' }, temperature, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
  });
  if (!r.ok) { console.error('[리허설] AI 오류', r.status, (await r.text()).slice(0, 200)); const e = new Error('AI 호출 실패'); e.status = 502; throw e; }
  const d = await r.json();
  try { return JSON.parse(d.choices?.[0]?.message?.content || '{}'); } catch (e) { const er = new Error('AI 응답을 읽지 못했습니다.'); er.status = 502; throw er; }
}
const rhClean = (v, n) => maskPII(ptStr(v, n));
function rhProfile(p) {
  p = p || {};
  const trait = RH_TRAITS[p.trait] ? p.trait : 'careful';
  return { gender: p.gender === '여' ? '여' : '남', age: rhClean(p.age, 20), job: rhClean(p.job, 40), family: rhClean(p.family, 60), insurance: rhClean(p.insurance, 220), goal: rhClean(p.goal, 120), extra: rhClean(p.extra, 120), trait };
}
const rhProfileText = (p) => `성별 ${p.gender} / 나이 ${p.age || '미정'} / 직업 ${p.job || '미정'} / 가족 ${p.family || '미정'} / 현재 가입한 보험: ${p.insurance || '정보 없음'} / 오늘 만남의 목적: ${p.goal || '보험 상담'} / 성향: ${RH_TRAITS[p.trait]}${p.extra ? ' / 기타: ' + p.extra : ''}`;
const rhLevelOf = (v) => { const n = Math.round(Number(v)); return n >= 1 && n <= 5 ? n : 1; };

app.post('/api/rehearsal/start', verifyToken, async (req, res) => {
  if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  try {
    await rhEnsure();
    const b = req.body || {}, level = rhLevelOf(b.level), p = rhProfile(b.profile);
    if (!p.age && !p.job) return res.status(400).json({ error: '고객의 나이나 직업을 입력해 주세요.' });
    const used = await pool.query(`SELECT COUNT(*)::int AS n FROM rehearsal_logs WHERE user_id = $1 AND created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul')`, [req.userId]);
    if (used.rows[0].n >= RH_DAILY) return res.status(429).json({ error: `하루 연습은 ${RH_DAILY}회까지 가능합니다. 내일 다시 이용해 주세요.` });
    let cases = [];
    try { cases = (await pool.query(`SELECT text FROM rehearsal_cases WHERE status = 'approved' ORDER BY random() LIMIT 6`)).rows.map(r => r.text); } catch (e) { /* 사례 없이 진행 */ }
    const sys = `당신은 보험 설계사의 상담 연습용 "가상 고객"을 설계합니다. 아래 고객 정보에 맞는 현실적인 인물의 속마음과 첫 마디를 JSON으로 만드세요.
규칙: 실제 사람의 이름·연락처·주소를 만들지 마세요. 속마음(hiddenReason)은 겉으로 하는 거절 뒤에 있는 진짜 이유(예: 과거 보험금 청구 거절 경험, 가족 병력에 대한 불안, 실직 후 고정지출 부담)이며, 설계사가 좋은 질문을 해야 드러납니다. 난이도 ${level}단계(${RH_LEVELS[level].name})에 맞게 설정하세요.
${cases.length ? `\n[실제 현장에서 들은 거절 말 예시 — 그대로 쓰지 말고 이 고객의 성격에 맞게 변형해 참고만 하세요]\n${cases.map(c => '- ' + c).join('\n')}\n` : ''}
JSON으로만 답하세요: {"hiddenReason":"속마음 한두 문장","concerns":["겉으로 내세울 걱정 3개"],"speakingStyle":"말투 한 줄(예: 짧고 퉁명스러움 / 차분하지만 따짐)","opening":"설계사가 자리에 앉았을 때 고객이 하는 첫 마디(1~2문장, 구어체)"}`;
    const j = await rhLLM(process.env.REHEARSAL_MODEL || 'gpt-4.1-mini', sys, `[고객 정보] ${rhProfileText(p)}`, 500, 0.9);
    const persona = { hiddenReason: ptStr(j.hiddenReason, 240), concerns: (Array.isArray(j.concerns) ? j.concerns : []).slice(0, 3).map(x => ptStr(x, 80)).filter(Boolean), speakingStyle: ptStr(j.speakingStyle, 80), opening: ptStr(j.opening, 200) };
    if (!persona.opening || !persona.hiddenReason) return res.status(502).json({ error: '가상 고객을 만들지 못했습니다. 다시 시도해 주세요.' });
    await pool.query(`INSERT INTO rehearsal_logs (user_id, level) VALUES ($1, $2)`, [req.userId, level]);
    res.json({ ok: true, persona, level, maxTurns: RH_MAX_TURNS, remainingToday: Math.max(0, RH_DAILY - used.rows[0].n - 1) });
  } catch (e) { console.error('[리허설] 시작 오류', e.message); res.status(e.status || 500).json({ error: e.status === 502 ? '가상 고객을 만들지 못했습니다. 잠시 후 다시 시도해 주세요.' : '연습을 시작하지 못했습니다: ' + e.message }); }
});

app.post('/api/rehearsal/turn', verifyToken, async (req, res) => {
  if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  if (!rhThrottle(req.userId, 40)) return res.status(429).json({ error: '요청이 너무 빠릅니다. 잠시 후 다시 시도해 주세요.' });
  try {
    const b = req.body || {}, level = rhLevelOf(b.level), p = rhProfile(b.profile), ps = b.persona || {};
    const turnNo = Math.max(1, Math.min(RH_MAX_TURNS, Math.round(Number(b.turnNo) || 1)));
    if (Number(b.turnNo) > RH_MAX_TURNS) return res.status(400).json({ error: `한 번의 연습은 ${RH_MAX_TURNS}번 주고받기까지입니다. 평가를 받아 주세요.` });
    const hist = (Array.isArray(b.history) ? b.history : []).slice(-24).map(h => ({ role: h && h.role === 'customer' ? 'customer' : 'agent', text: rhClean(h && h.text, 600) })).filter(h => h.text);
    if (!hist.length || hist[hist.length - 1].role !== 'agent') return res.status(400).json({ error: '설계사의 말이 없습니다.' });
    let trust = Math.max(0, Math.min(100, Math.round(Number(b.trust)))); if (!Number.isFinite(trust)) trust = 25;
    const sys = `당신은 보험 설계사의 상담 연습 상대인 "가상 고객"입니다. 이 고객 역할만 하세요. 설계사를 훈수하거나 AI임을 밝히거나 평가하지 마세요.
[고객 정보] ${rhProfileText(p)}
[속마음 — 설계사가 공감하고 좋은 질문을 할 때만 조금씩 드러냄] ${ptStr(ps.hiddenReason, 240)}
[겉으로 내세우는 걱정] ${(Array.isArray(ps.concerns) ? ps.concerns : []).map(x => ptStr(x, 80)).join(' / ')}
[말투] ${ptStr(ps.speakingStyle, 80)}
[난이도 ${level}단계: ${RH_LEVELS[level].name}] ${RH_LEVELS[level].rules}
[현재 마음 열림 ${trust}/100, ${turnNo}번째 주고받기]
규칙:
1) 대사는 1~3문장의 자연스러운 구어체. 설명하지 말고 사람처럼 반응합니다.
2) 설계사가 압박·과장·단정·전문용어 남발·일방적 설명을 하면 더 방어적으로, 공감·열린 질문·쉬운 설명·정직한 설명을 하면 조금씩 마음을 엽니다. 한 번에 크게 바뀌지 않습니다.
3) 보험 사실을 물을 때는 고객의 질문이나 들은 이야기, 오해로 표현하고 사실을 단정해 가르치지 않습니다.
4) 욕설·인신공격·성적 표현은 하지 않습니다.
5) 현실적인 진전은 "다음에 설계서를 한번 보겠다" 수준까지입니다. 계약 체결을 약속하지 않습니다.
6) 마음 열림이 높아지고 설계사가 다음 약속 등 마무리를 시도했을 때만 end를 "positive"로, 대화가 완전히 틀어져 고객이 자리를 뜨려 할 때만 "negative"로 하고, 그 외에는 빈 문자열입니다.
JSON으로만 답하세요: {"reply":"고객의 말","trustDelta":-15~15 정수(설계사의 직전 말에 대한 마음 변화),"revealed":속마음을 이번 대사에서 드러냈는가 true/false,"objection":"이번 대사의 거절·질문 유형을 2~6글자로(예: 가격부담, 미루기, 타사비교, 말꼬리, 상품구조, 불신, 가족반대)","end":""|"positive"|"negative"}`;
    const msgs = hist.map(h => `${h.role === 'agent' ? '설계사' : '고객'}: ${h.text}`).join('\n');
    const j = await rhLLM(process.env.REHEARSAL_MODEL || 'gpt-4.1-mini', sys, `[지금까지의 대화]\n${msgs}\n\n고객의 다음 대사를 만드세요.`, 450, 0.85);
    const reply = ptStr(j.reply, 400);
    if (!reply) return res.status(502).json({ error: '고객이 대답하지 못했습니다. 다시 시도해 주세요.' });
    const delta = Math.max(-15, Math.min(15, Math.round(Number(j.trustDelta) || 0)));
    const newTrust = Math.max(0, Math.min(100, trust + delta));
    let end = j.end === 'positive' && newTrust >= 70 ? 'positive' : (j.end === 'negative' && turnNo >= 4 ? 'negative' : '');
    if (!end && turnNo >= RH_MAX_TURNS) end = 'limit';
    res.json({ ok: true, reply, trust: newTrust, delta, revealed: !!j.revealed, objection: ptStr(j.objection, 12), end });
  } catch (e) { console.error('[리허설] 대화 오류', e.message); res.status(e.status || 500).json({ error: '고객이 대답하지 못했습니다. 잠시 후 다시 시도해 주세요.' }); }
});

// 규정 위험 표현은 AI가 아니라 고정 규칙으로 점검합니다(같은 말은 항상 같은 결과).
const RH_RISKY = [
  [/무조건|반드시\s*(나옵|지급|보장|받)|100\s?%|백\s?퍼센트/, '결과를 단정하는 표현', '"약관상 지급 조건에 해당하면 지급됩니다. 조건은 이렇습니다"처럼 조건을 함께 설명하세요.'],
  [/손해(\s*볼)?\s*(일)?\s*없|절대\s*(안|손해)/, '손해가 없다는 단정', '"단점은 이런 점이 있고, 그래서 이렇게 확인해 보시면 좋습니다"처럼 불리한 점도 함께 설명하세요.'],
  [/원금(이)?\s*(보장|손실\s*없)|은행\s*(이자)?보다\s*(낫|좋|높)|적금(보다|처럼)/, '저축·원금 보장으로 오인하게 하는 표현', '보장성 보험인지 저축성 보험인지, 해지환급금이 얼마나 될 수 있는지 사실대로 설명하세요.'],
  [/지금\s*(안|가입\s*안)\s*하면|안\s*하면\s*(큰일|후회)|오늘\s*(까지만|만\s*가능)|마지막\s*기회/, '불안·압박으로 결정을 재촉하는 표현', '재촉하지 말고 "충분히 비교해 보시고 궁금한 점을 물어보세요"로 바꾸세요.'],
  [/최고(의)?\s*(상품|보험)|제일\s*좋은|다른\s*(데|회사)(는|도)\s*(다\s*)?(별로|안\s*좋|사기)/, '근거 없는 최상급·타사 비방', '내용 비교의 근거(보장 범위, 보험료 구조)를 들어 설명하세요.'],
  [/병원(에)?\s*안\s*가도|건강\s*(고지|알릴).{0,6}(안\s*해도|괜찮|넘어)|고지\s*(안|하지)\s*(해도|않아도)/, '고지의무를 가볍게 말하는 표현', '고지의무는 정확히 알리셔야 한다는 점을 먼저 설명하세요.'],
];
function rhCompliance(agentTexts) {
  const out = [];
  agentTexts.forEach(t => { RH_RISKY.forEach(([re, risk, fix]) => { const m = re.exec(t); if (m && !out.some(o => o.risk === risk)) out.push({ quote: ptStr(t, 160), match: m[0], risk, fix }); }); });
  return out;
}
const RH_ITEMS = ['공감·경청', '질문 기술', '설명의 명확성', '거절 처리', '말꼬리·반론 대응', '클로징 시도'];
app.post('/api/rehearsal/report', verifyToken, async (req, res) => {
  if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' });
  if (!rhThrottle(req.userId + ':r', 8)) return res.status(429).json({ error: '요청이 너무 빠릅니다. 잠시 후 다시 시도해 주세요.' });
  try {
    const b = req.body || {}, level = rhLevelOf(b.level), p = rhProfile(b.profile), ps = b.persona || {};
    const hist = (Array.isArray(b.history) ? b.history : []).slice(-30).map(h => ({ role: h && h.role === 'customer' ? 'customer' : 'agent', text: rhClean(h && h.text, 600) })).filter(h => h.text);
    const agentTexts = hist.filter(h => h.role === 'agent').map(h => h.text);
    if (agentTexts.length < 3) return res.status(400).json({ error: '연습이 너무 짧아 평가할 수 없습니다. 최소 3번은 주고받아 주세요.' });
    const trustLog = (Array.isArray(b.trustLog) ? b.trustLog : []).slice(0, 14).map(n => Math.max(0, Math.min(100, Math.round(Number(n) || 0))));
    const transcript = hist.map(h => `${h.role === 'agent' ? '설계사' : '고객'}: ${h.text}`).join('\n');
    const sys = `당신은 보험 설계사의 상담 연습을 평가하는 시니어 코치입니다. 아래는 설계사가 가상 고객(AI)과 한 연습 대화입니다. 난이도는 ${level}단계(${RH_LEVELS[level].name})입니다.
원칙:
1) 칭찬과 지적은 반드시 대화에 실제로 있는 말을 근거로 하고, quote에는 대화의 문장을 그대로(짧게) 옮기세요. 없는 말을 지어내지 마세요.
2) 고칠 점마다 "이렇게 말해 보세요" 예시 문장(better)을 입말로 구체적으로 주세요.
3) 평가 항목(ratings)은 정확히 다음 6개를 이 순서로, 각 1~5점 정수로 매기세요: ${RH_ITEMS.join(', ')}. 점수는 이 연습 대화만 근거로 하고, 난이도가 높을수록 기대 수준도 높입니다.
4) 고객의 숨은 속마음은 "${ptStr(ps.hiddenReason, 240)}"입니다. 설계사가 이를 끌어냈는지(revealed)와 놓친 질문을 평가하세요.
5) 고객이 설계사의 앞선 말을 되짚어 따진 부분(말꼬리)이 있으면 tailTraps에 고객 말(customerQuote)과 설계사의 대응(agentQuote)을 옮기고 verdict를 "잘 대응" 또는 "아쉬움"으로 판단하세요. 없으면 빈 배열.
6) 설계사가 상품·보장·약관에 관해 구체적으로 말한 문장은 factCheck에 모으되, 맞고 틀림을 단정하지 말고 "약관·상품설명서로 확인이 필요합니다"라는 취지로 note를 쓰세요. (당신은 해당 약관을 보고 있지 않습니다.)
7) 심리 상태나 성격을 진단하지 마세요. 대화에서 관찰된 말과 행동만 평가하세요.
JSON으로만 답하세요:
{"summary":"한두 문장 총평(잘한 점 먼저)","ratings":[{"name":"항목명","score":1~5,"comment":"근거 한 줄"}],"strengths":[{"quote":"실제 문장","why":"왜 좋았나"}],"improvements":[{"quote":"실제 문장","issue":"무엇이 아쉬운가","better":"이렇게 말해 보세요"}],"hidden":{"revealed":true/false,"comment":"속마음을 끌어냈는지, 어떤 질문이 필요했는지"},"tailTraps":[{"customerQuote":"","agentQuote":"","verdict":"잘 대응|아쉬움","better":"더 나은 대응"}],"factCheck":[{"quote":"실제 문장","note":"확인이 필요한 이유"}],"nextActions":["다음 연습 과제 2~3개"]}
[고객 정보] ${rhProfileText(p)}
[연습 대화]
${transcript}`;
    const j = await rhLLM(process.env.ANALYSIS_MODEL || 'gpt-4.1', sys, '이 연습을 평가해 주세요.', 3200, 0.3);
    const norm = (t) => String(t || '').replace(/[\s"'“”‘’.,!?…·\-~()]/g, '');
    const full = norm(transcript);
    const Q = (q) => { const t = ptStr(q, 200); return t && full.includes(norm(t)) ? t : ''; };
    const A = (v, n) => (Array.isArray(v) ? v : []).slice(0, n);
    const ratings = RH_ITEMS.map(name => { const f = A(j.ratings, 10).find(x => x && ptStr(x.name, 20) === name) || {}; return { name, score: Math.max(1, Math.min(5, Math.round(Number(f.score) || 3))), comment: ptStr(f.comment, 160) }; });
    const compliance = rhCompliance(agentTexts);
    const base = Math.round(ratings.reduce((a, r) => a + r.score, 0) / ratings.length * 20);
    const penalty = Math.min(15, compliance.length * 5);
    const total = Math.max(0, base - penalty);
    const report = {
      level, total, base, penalty, pass: total >= RH_PASS, passScore: RH_PASS,
      summary: ptStr(j.summary, 400), ratings,
      strengths: A(j.strengths, 4).map(x => ({ quote: Q(x && x.quote), why: ptStr(x && x.why, 200) })).filter(x => x.why),
      improvements: A(j.improvements, 6).map(x => ({ quote: Q(x && x.quote), issue: ptStr(x && x.issue, 200), better: ptStr(x && x.better, 300) })).filter(x => x.issue),
      hidden: { revealed: !!(j.hidden && j.hidden.revealed), comment: ptStr(j.hidden && j.hidden.comment, 300) },
      tailTraps: A(j.tailTraps, 4).map(x => ({ customerQuote: Q(x && x.customerQuote), agentQuote: Q(x && x.agentQuote), verdict: /잘/.test(ptStr(x && x.verdict, 10)) ? '잘 대응' : '아쉬움', better: ptStr(x && x.better, 260) })).filter(x => x.customerQuote || x.better),
      factCheck: A(j.factCheck, 5).map(x => ({ quote: Q(x && x.quote), note: ptStr(x && x.note, 200) })).filter(x => x.quote),
      compliance, nextActions: A(j.nextActions, 4).map(x => ptStr(x, 200)).filter(Boolean), trustLog,
    };
    console.log('[리허설] 평가 완료 | 단계', level, '| 점수', total, '| 규정 지적', compliance.length);
    res.json({ ok: true, report });
  } catch (e) { console.error('[리허설] 평가 오류', e.message); res.status(e.status || 500).json({ error: '평가를 만들지 못했습니다. 잠시 후 다시 시도해 주세요.' }); }
});

// 설계사가 현장에서 들은 거절 말을 제안 → 상무가 승인한 것만 연습 고객이 참고합니다.
app.post('/api/rehearsal/suggest', verifyToken, async (req, res) => {
  try {
    await rhEnsure();
    const text = rhClean(req.body && req.body.text, 200);
    if (text.length < 8) return res.status(400).json({ error: '거절 말을 8자 이상 적어 주세요. (고객 이름·연락처는 쓰지 마세요)' });
    const used = await pool.query(`SELECT COUNT(*)::int AS n FROM rehearsal_cases WHERE user_id = $1 AND created_at >= now() - interval '1 day'`, [req.userId]);
    if (used.rows[0].n >= 5) return res.status(429).json({ error: '하루 5건까지 제안할 수 있습니다.' });
    await pool.query(`INSERT INTO rehearsal_cases (user_id, text) VALUES ($1, $2)`, [req.userId, text]);
    res.json({ ok: true });
  } catch (e) { console.error('[리허설] 제안 오류', e.message); res.status(500).json({ error: '제안을 저장하지 못했습니다.' }); }
});
app.get('/api/admin/rehearsal', verifyToken, requireSuperAdmin, async (req, res) => {
  try {
    await rhEnsure();
    const cases = (await pool.query(`SELECT c.id, c.text, c.status, c.created_at, u.name FROM rehearsal_cases c LEFT JOIN users u ON u.id = c.user_id WHERE c.status IN ('pending','approved') ORDER BY (c.status = 'pending') DESC, c.created_at DESC LIMIT 100`)).rows;
    const usage = (await pool.query(`SELECT u.name, COUNT(*)::int AS n FROM rehearsal_logs l JOIN users u ON u.id = l.user_id WHERE l.created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul' GROUP BY u.name ORDER BY n DESC LIMIT 100`)).rows;
    res.json({ ok: true, cases, usage });
  } catch (e) { res.status(500).json({ error: '불러오지 못했습니다: ' + e.message }); }
});
app.post('/api/admin/rehearsal/cases/:id', verifyToken, requireSuperAdmin, async (req, res) => {
  try {
    await rhEnsure();
    const id = Number(req.params.id), act = String((req.body || {}).action || '');
    if (!id || !['approve', 'reject', 'delete'].includes(act)) return res.status(400).json({ error: '잘못된 요청입니다.' });
    if (act === 'delete') await pool.query(`DELETE FROM rehearsal_cases WHERE id = $1`, [id]);
    else await pool.query(`UPDATE rehearsal_cases SET status = $2, reviewed_at = now() WHERE id = $1`, [id, act === 'approve' ? 'approved' : 'rejected']);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: '처리하지 못했습니다: ' + e.message }); }
});

app.use('/api/auth', authRoutes);

// ── 4) 개인 일정 (카테고리별, 로그인 필요) ─────────────────────
app.use('/api/schedule', scheduleRoutes);

// ── 5) 관리자 전용 기능 (승인 관리, 약관/보상사례 관리) ──────────
app.use('/api/admin/knowledge', verifyToken, requireSuperAdmin, knowledge.router);
app.use('/api/admin', adminRoutes);

// ── 6) 약관/보상사례 읽기 (로그인한 설계사 전체) ─────────────────
app.use('/api/content', contentRoutes);

// ── 7) 지사 목록 (회원가입 화면은 로그인 전이라 인증 없이 조회 가능) ─
app.use('/api/branches', branchRoutes);

const PORT = process.env.PORT || 3000;

initDb()
  .catch(err => console.error('DB 초기화 중 오류:', err))
  .finally(() => {
    app.listen(PORT, () => {
      console.log(`리더스 AI 비서 백엔드 서버 실행 중 (port ${PORT})`);
    });
  });
