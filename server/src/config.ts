export const config = {
  port: Number(process.env.PORT || 8787),
  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  liveModel: process.env.CLAUDE_LIVE_MODEL || 'claude-haiku-5-5',
  followupModel: process.env.CLAUDE_FOLLOWUP_MODEL || 'claude-sonnet-5-5',
  sttKey: process.env.STT_API_KEY || '',
  sttBaseUrl: (process.env.STT_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
  // Full large-v3: slower than turbo but noticeably more accurate on quiet, accented speech.
  sttModel: process.env.STT_MODEL || 'whisper-large-v3',
  // Who mic audio with speakerRole "unknown" belongs to. Real G2 tags self/other;
  // the simulator sends "unknown", so set "me" to test speaking as the wearer.
  micUnknownAs: parseMicUnknownAs(process.env.MIC_UNKNOWN_AS),
  // Log mic level once per second of audio (drops are always logged).
  micDebug: ['1', 'true', 'yes'].includes((process.env.MIC_DEBUG || '').trim().toLowerCase()),
  // Ignore all mic audio: for scripted demos where every line is sent as text.
  micOff: ['1', 'true', 'yes'].includes((process.env.MIC_OFF || '').trim().toLowerCase()),
};

function parseMicUnknownAs(v: string | undefined): 'me' | 'them' {
  const x = (v || '').trim().toLowerCase();
  if (x === 'me' || x === 'them') return x;
  if (x) console.warn(`[closer] MIC_UNKNOWN_AS="${v}" is not "me" or "them". Using "them".`);
  return 'them';
}

export const hasClaude = () => Boolean(config.anthropicKey);
export const hasStt = () => Boolean(config.sttKey);
