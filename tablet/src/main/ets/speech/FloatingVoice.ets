import { abilityAccessCtrl, common } from '@kit.AbilityKit';
import type { PermissionRequestResult } from '@kit.AbilityKit';
import { audio } from '@kit.AudioKit';
import { HMS_CHUNK_BYTES } from 'appstate';
import { HeadsetVoiceController, ReadAloud } from 'platform';
import { isSystemSpeechBusy, SystemSpeechRecognizer } from './SystemSpeechRecognizer';
import type { SystemSpeechEvents } from './SystemSpeechRecognizer';

interface VoiceCallbacks {
  speech: () => void;
  transcript: (text: string) => void;
  finalText: (text: string) => void;
  quiet: () => void;
  warning: (reason: string) => void;
  error: (reason: string) => void;
}

// 每句独占一个识别会话。long 模式的累计文本不能跨指令复用。
class VoiceRound implements SystemSpeechEvents {
  readonly engine: SystemSpeechRecognizer = new SystemSpeechRecognizer('long', this);
  ready: boolean = false;
  heard: boolean = false;
  notified: boolean = false;
  failed: boolean = false;
  completed: boolean = false;
  finalText: string = '';
  lead: Uint8Array = new Uint8Array(0);
  private latestText: string = '';
  private ending: boolean = false;
  private closing: boolean = false;
  private timer: number = -1;
  private speech: () => void;
  private preview: (text: string) => void;
  private end: () => void;

  constructor(speech: () => void, preview: (text: string) => void, end: () => void) {
    this.speech = speech;
    this.preview = preview;
    this.end = end;
  }

  private schedule(ms: number): void {
    if (this.closing) return;
    if (this.timer >= 0) clearTimeout(this.timer);
    this.timer = setTimeout(this.end, ms);
  }

  onState(state: string, detail: string): void {
    if (state === 'onError' || state === 'finish-timeout') {
      // 结束回执超时不抹掉已经明确定稿的句子。无定稿的超时当作空轮。
      this.failed = true;
      this.schedule(0);
    } else if (state === 'onComplete') {
      this.completed = true;
      // 引擎正常结束时可能只回调最后一帧累计文本，不再重发非空 final。
      if (!this.failed) this.finalText = this.latestText;
      this.schedule(0);
    } else if (state === 'onEvent' && detail.startsWith('code=1 ')) {
      this.ending = false;
      this.heard = true; // VAD 只负责断句，噪声不能打断正在执行的设备操作。
      this.schedule(3000); // 噪声触发 VAD 却始终没有结果时解除挂起。
    } else if (state === 'onEvent' && detail.startsWith('code=3 ') && this.heard) {
      this.ending = true;
      this.schedule(220);
    }
  }

  onTranscript(live: string, text: string, isFinal?: boolean): void {
    const clean = text.trim();
    if (clean.length === 0 || this.failed) return;
    this.heard = true;
    if (!this.notified) {
      this.notified = true;
      this.speech();
    }
    // Core Speech Kit 会反复修正同一分句。text 已含前缀，不能把各次结果相加。
    this.latestText = clean;
    this.preview(text);
    const confirmed = isFinal ?? (live.length === 0);
    if (confirmed || this.completed) this.finalText = clean;
    this.schedule(this.completed ? 0 : (this.ending || confirmed ? 220 : 1400));
  }

  close(): void {
    this.closing = true;
    if (this.timer >= 0) clearTimeout(this.timer);
  }
}

/** 悬浮球连续收音。关闭时作废所有在途授权、识别和重启回调。 */
export class FloatingVoice {
  private active: VoiceCallbacks | undefined = undefined;
  private round: VoiceRound | undefined = undefined;
  private capturer: audio.AudioCapturer | undefined = undefined;
  private pending: Uint8Array = new Uint8Array(0);

  async start(context: common.UIAbilityContext, onSpeech: () => void, onFinal: (text: string) => void,
    onQuiet: () => void, onError: (reason: string) => void,
    onTranscript: (text: string) => void, onWarning: (reason: string) => void): Promise<boolean> {
    if (this.active !== undefined) return false;
    const cb: VoiceCallbacks = {
      speech: onSpeech, transcript: onTranscript, finalText: onFinal, quiet: onQuiet, error: onError, warning: onWarning
    };
    this.active = cb;
    let reason: string = '需要麦克风权限';
    try {
      const result: PermissionRequestResult = await abilityAccessCtrl.createAtManager()
        .requestPermissionsFromUser(context, ['ohos.permission.MICROPHONE']);
      if (this.active !== cb) return false;
      if (result.authResults[0] !== 0) return this.fail(cb, reason);
      reason = '语音识别不可用';
      if (!await this.arm(cb) || this.active !== cb) return false;
      ReadAloud.sharedInstance().stop();
      reason = '麦克风不可用';
      const options: audio.AudioCapturerOptions = {
        streamInfo: {
          samplingRate: audio.AudioSamplingRate.SAMPLE_RATE_16000,
          channels: audio.AudioChannel.CHANNEL_1,
          sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
          encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW
        },
        capturerInfo: { source: audio.SourceType.SOURCE_TYPE_MIC, capturerFlags: 0 }
      };
      const cap: audio.AudioCapturer = await audio.createAudioCapturer(options);
      if (this.active !== cb) {
        await this.releaseMic(cap);
        return false;
      }
      this.capturer = cap;
      cap.on('readData', (data: ArrayBuffer): void => {
        if (this.active === cb) this.feed(cb, data);
      });
      await cap.start();
      return this.active === cb;
    } catch (_e) {
      return this.fail(cb, reason);
    }
  }

  private async arm(cb: VoiceCallbacks): Promise<boolean> {
    if (this.active !== cb) return false;
    if (HeadsetVoiceController.sharedInstance().isEnabled()) return this.fail(cb, '请先关闭耳机语音');
    if (isSystemSpeechBusy()) return this.fail(cb, '语音识别正被占用');
    const round: VoiceRound = new VoiceRound((): void => {
      if (this.active === cb && this.round === round) cb.speech();
    }, (text: string): void => {
      if (this.active === cb && this.round === round) cb.transcript(text);
    }, (): void => {
      if (this.round === round) void this.next(cb, round);
    });
    this.round = round;
    await round.engine.start();
    if (this.round !== round) {
      round.engine.cancel();
      return false;
    }
    round.ready = true;
    if (this.pending.length >= HMS_CHUNK_BYTES) this.feed(cb, new ArrayBuffer(0));
    return true;
  }

  private feed(cb: VoiceCallbacks, data: ArrayBuffer): void {
    // 收尾和重新建引擎期间保留短暂的句首音频，积压过长则停用，避免执行截断的指令。
    if (data.byteLength + this.pending.length > 96000) {
      this.fail(cb, '语音识别超时');
      return;
    }
    const pcm: Uint8Array = new Uint8Array(this.pending.length + data.byteLength);
    pcm.set(this.pending);
    pcm.set(new Uint8Array(data), this.pending.length);
    const round: VoiceRound | undefined = this.round;
    if (round === undefined || !round.ready || round.completed) {
      this.pending = pcm;
      return;
    }
    let offset: number = 0;
    while (offset + HMS_CHUNK_BYTES <= pcm.length && !round.completed && !round.engine.needsRotate()) {
      round.engine.writePcm(pcm.subarray(offset, offset + HMS_CHUNK_BYTES));
      offset += HMS_CHUNK_BYTES;
    }
    this.pending = pcm.slice(offset);
    // 静音时提前换会话。长句到达引擎上限时先收尾拿定稿，未消费的 PCM 留给下一轮。
    const written: number = round.engine.writtenBytes();
    if (!round.heard && written >= 310400) {
      // VAD 回调略晚于实际开口。仅静音轮换时向新会话回放边界前的 300ms，保住短句句首。
      const edge: Uint8Array = new Uint8Array(round.lead.length + offset);
      edge.set(round.lead);
      edge.set(pcm.subarray(0, offset), round.lead.length);
      round.lead = edge.slice(-9600);
      if (written >= 320000) {
        const replay: Uint8Array = new Uint8Array(round.lead.length + this.pending.length);
        replay.set(round.lead);
        replay.set(this.pending, round.lead.length);
        this.pending = replay;
      }
    }
    if (round.engine.needsRotate() || (!round.heard && written >= 320000)) {
      void this.next(cb, round);
    }
  }

  private async next(cb: VoiceCallbacks, round: VoiceRound): Promise<void> {
    round.close();
    if (!round.ready) {
      // 引擎可能在 start() 的 onStart 轮询返回前就报告错误。
      this.fail(cb, '语音识别启动失败');
      return;
    }
    round.ready = false;
    try {
      if (round.completed || round.failed) {
        // 引擎已结束，此时再 finish 会报错、拖慢下一轮。
        round.engine.release();
      } else if (!round.heard) {
        round.engine.cancel();
      } else {
        await round.engine.finish(2000);
      }
      if (this.active !== cb) return;
      if (round.failed && !round.heard) {
        // 未收到任何语音就报告引擎错误，走有退避的启动恢复，避免反复创建失败。
        this.fail(cb, '语音识别失败');
        return;
      }
      this.round = undefined;
      if (round.notified) {
        if (round.finalText.length > 0) cb.finalText(round.finalText);
        else {
          cb.quiet();
          cb.warning('上一句未识别完整，请重说');
        }
      }
      await this.arm(cb);
    } catch (_e) {
      this.fail(cb, '语音识别不可用');
    }
  }

  private fail(cb: VoiceCallbacks, reason: string): boolean {
    if (this.active === cb) {
      this.stop();
      cb.error(reason);
    }
    return false;
  }

  stop(): void {
    const cb: VoiceCallbacks | undefined = this.active;
    this.active = undefined;
    const cap: audio.AudioCapturer | undefined = this.capturer;
    this.capturer = undefined;
    if (cap !== undefined) void this.releaseMic(cap);
    this.pending = new Uint8Array(0);
    const round: VoiceRound | undefined = this.round;
    this.round = undefined;
    if (round !== undefined) {
      round.close();
      // start 尚未返回时由 arm 取消。finish 已在执行时由它自身释放单引擎租约。
      if (round.ready) round.engine.cancel();
      if (round.notified) cb?.quiet();
    }
  }

  private async releaseMic(cap: audio.AudioCapturer): Promise<void> {
    try { cap.off('readData'); } catch (_e) { /* 尚未订阅 */ }
    try { await cap.stop(); } catch (_e) { /* 尚未开始 */ }
    try { await cap.release(); } catch (_e) { /* 已释放 */ }
  }
}
