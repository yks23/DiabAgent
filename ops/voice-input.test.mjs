import test from 'node:test';
import assert from 'node:assert/strict';
import {downsampleTo16k, encodeMonoWav, hasSpeechEnergy} from '../harness/goal-console/voice-input.js';
import {transcribeAudio} from '../harness/src/goal-console.mjs';

test('encodeMonoWav, downsampleTo16k, and hasSpeechEnergy work cleanly', () => {
  const silent = new Float32Array(4800);
  assert.equal(hasSpeechEnergy(silent), false);

  // 0.1s sine wave at 48kHz -> downsampled to 16kHz (1600 samples)
  const tone48k = new Float32Array(4800);
  for (let i = 0; i < tone48k.length; i++) tone48k[i] = 0.25 * Math.sin(2 * Math.PI * 440 * i / 48000);
  assert.equal(hasSpeechEnergy(tone48k), true);

  const tone16k = downsampleTo16k(tone48k, 48000);
  assert.equal(tone16k.length, 1600);
  assert.equal(hasSpeechEnergy(tone16k), true);

  const wav = encodeMonoWav(tone16k, 16000);
  const buf = Buffer.from(wav);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(buf.readUInt32LE(24), 16000);
  assert.equal(buf.readUInt16LE(22), 1);
  assert.equal(buf.readUInt16LE(34), 16);
  assert.equal(buf.length, 44 + 1600 * 2);
});

test('transcribeAudio sends WAV data URI to omni model and strips markers', async () => {
  const wav = encodeMonoWav(new Float32Array(1600).fill(0.1), 16000);
  const b64 = Buffer.from(wav).toString('base64');

  let capturedUrl = null;
  let capturedBody = null;
  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      async json() {
        return {choices: [{message: {content: '“帮我打1U，刚喝了杨枝甘露30克”'}}]};
      },
    };
  };

  const result = await transcribeAudio(
    {data: b64, format: 'wav'},
    {baseUrl: 'https://example.test/v1', apiKey: 'sk-test', model: 'qwen3.8-omni-flash'},
    mockFetch,
  );
  assert.equal(capturedUrl, 'https://example.test/v1/chat/completions');
  assert.equal(capturedBody.model, 'qwen3.8-omni-flash');
  assert.equal(capturedBody.enable_thinking, false);
  assert.equal(capturedBody.messages[0].role, 'system');
  assert.ok(capturedBody.messages[1].content[0].input_audio.data.startsWith('data:audio/wav;base64,'));
  assert.equal(result.text, '帮我打1U，刚喝了杨枝甘露30克');

  // Server-side silence short-circuit: never hits upstream model
  let fetchCalled = false;
  const silentWav = encodeMonoWav(new Float32Array(1600), 16000);
  const silentResult = await transcribeAudio(
    {data: Buffer.from(silentWav).toString('base64'), format: 'wav'},
    {baseUrl: 'https://example.test/v1', apiKey: 'sk-test'},
    async () => { fetchCalled = true; throw Error('should not call upstream for silence'); },
  );
  assert.equal(fetchCalled, false);
  assert.equal(silentResult.text, '');

  const emptyResult = await transcribeAudio(
    {data: b64, format: 'wav'},
    {baseUrl: 'https://example.test/v1', apiKey: 'sk-test'},
    async () => ({ok: true, status: 200, async json() { return {choices: [{message: {content: '[空]'}}]}; }}),
  );
  assert.equal(emptyResult.text, '');

  await assert.rejects(
    () => transcribeAudio({data: '', format: 'wav'}, {baseUrl: 'https://example.test/v1', apiKey: 'sk-test'}, mockFetch),
    err => err.status === 400,
  );
});
