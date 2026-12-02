# AI Phone Voice Agent

Bilingual (Hindi / English) AI voice agent that holds a real two-way conversation over an
ordinary phone call — **inbound and outbound** — built on **Exotel AgentStream**.

Everything runs on free tiers. No all-in-one voice platform (Vapi / Retell / Bland) is used.

> **Status:** scaffold in progress. See [`EXOTEL-PLAN.md`](EXOTEL-PLAN.md) for the telephony
> design and [`PLAN.md`](PLAN.md) for the overall build plan.

---

## Why Exotel AgentStream

The Voicebot applet gives a bidirectional WebSocket carrying **raw PCM16 LE mono**, and it
supports **24 kHz** — which is exactly our pipeline's canonical rate. That makes the telephony
bridge close to a pass-through: base64 decode in, base64 encode out. No µ-law tables, no
resampling, no WebRTC, no UDP.

It also gives `clear` as a first-class event, which is precisely what barge-in needs.

| | Typical PSTN bridge | Exotel AgentStream |
|---|---|---|
| Encoding | G.711 µ-law 8 kHz | Raw PCM16 LE mono |
| Sample rates | 8 kHz fixed | 8k / 16k / **24k** |
| Conversion needed | µ-law decode + resample | base64 only |
| Barge-in | buffer-drop workaround | native `clear` event |
| Transport | WebRTC / UDP | plain WSS |

---

## Architecture

```
   Caller (PSTN)
        │
        ▼
   Exotel Exophone ──► App flow ──► Voicebot applet
        │
        │  wss://<host>/exotel-stream?sample-rate=24000
        ▼
   ┌──────────────────────────────────────────────┐
   │  ExotelBridge      base64 ⟷ PCM16 @ 24 kHz   │
   │       │                                      │
   │  CallingAgent                                │
   │    VAD ─► STT ─► LLM ─► TTS                  │
   │    barge-in ─► send {event:"clear"}          │
   │    tools over the mock SQLite dataset        │
   └───────────────────┬──────────────────────────┘
                       │ every stage
                       ▼
     Call · CallEvent · Transcript   (SQLite)
                       │
                       ▼
          Dashboard: search · timeline · transcript
```

---

## Project layout

```
src/
  bridges/exotel.ts     Exotel AgentStream bridge (+ __selfTest)
  ...                   (agent, providers, campaigns, dashboard — in progress)
prisma/schema.prisma    Call, CallEvent, Transcript, Contact, Campaign, KnowledgeBase
loadtest/               fake AgentStream clients (planned)
scripts/seed.ts         25+ mock records + FAQ (planned)
```

---

## Setup

```bash
cp .env.example .env     # fill in keys — never commit .env
npm install
npm run db:push
npm run db:seed
npm run dev
```

Point the Exotel Voicebot applet's URL at:

```
wss://<your-host>/exotel-stream?sample-rate=24000
```

Behind nginx, the WebSocket location needs a long read timeout — Exotel allows sessions up to
60 minutes, and nginx's 60-second default would cut calls off mid-sentence:

```nginx
location /exotel-stream {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3700s;
}
```

---

## Protocol notes worth knowing

Exotel's two documentation pages disagree with each other in several places, so the bridge
parses defensively:

- `sequence_number` and `chunk` appear as both strings and integers
- `media_format.encoding` is `"raw"` on one page and `"audio/x-raw"` on the other
- Outbound chunks must be a multiple of **320 bytes**, minimum **3200**, maximum **100000**
- The docs call 3200 bytes "100 ms" — that is only true at 16 kHz. At 24 kHz, 100 ms is
  **4800** bytes; at 8 kHz, 100 ms is 1600 bytes, which is *below* the stated minimum. The
  bridge computes this per-rate rather than hardcoding.
- Always read the granted rate from `start.media_format.sample_rate` instead of assuming the
  rate you requested was honoured.

Verify the chunk maths without a call or a socket:

```bash
npx tsx src/bridges/exotel.ts
```

---

## Credits

The conversation pipeline (streaming agent loop, STT/LLM/TTS provider adapters, knowledge-base
prompt builder) is adapted from an earlier personal project of the author's. The Exotel
bridge, campaign engine, traceability layer, caller verification and load-test harness are
written for this project.

---

## License

Not for redistribution — assessment submission.
