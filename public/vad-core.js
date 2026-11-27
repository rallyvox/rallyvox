// 自由说话的门控状态机:只做数值计算,不碰浏览器接口,音频线程(vad-worklet.js)与 Node 单元测试共用。
// 全部按采样数计时,不依赖定时器与系统时钟。
//
// 两种工作方式(configure 的 mode 与 threshold 决定):
//   门控(mode 为 'vad' 且 threshold > 0):每 10 毫秒一帧判断有没有人声,有才放行;输出比输入晚 32 毫秒(前瞻),
//     判定出「开口」时起音还没走到输出端,淡入后正好接上,首字不被切掉;
//   直通(按键说话 / 喊话 / 广播,或 threshold 为 0 即常开):原样输出,没有额外延迟。常开时 speaking 恒为真。
// 软限幅:0.85 以内原样,超过后平滑地趋近 0.98(在 0.85 处斜率连续),拉高麦克风增益后大喊也不会削波
const knee = 0.85, headroom = 0.98 - knee;
export const softLimit = x => {
  const size = Math.abs(x);
  return size <= knee ? x : Math.sign(x) * (knee + headroom * Math.tanh((size - knee) / headroom));
};

export class VadGate {
  constructor({ sampleRate = 48000, hasProb = false, micGain = 1 } = {}) {
    const ms = value => Math.round(sampleRate * value / 1000);
    this.hasProb = hasProb; // 输入是否带 RNNoise 的语音概率
    this.frame = ms(10);
    this.lookahead = ms(32);
    this.fadeIn = ms(10);
    this.fadeOut = ms(30);
    this.hold = ms(800); // 尾音保持:连续这么久没有人声才关门
    // 底噪跟踪的每帧系数:往上学得慢(约 2 秒),往下落得快(约 0.4 秒),免得把人声学成底噪
    this.floorUp = 1 - Math.exp(-0.01 / 2);
    this.floorDown = 1 - Math.exp(-0.01 / 0.4);
    this.ring = new Float32Array(this.lookahead);
    this.at = 0; // 环形缓冲的写位置
    this.mode = 'open';
    this.threshold = 0;
    this.noiseFloor = 0;
    this.level = 0; // 最近一帧的均方根,供音量条使用
    this.prob = 0; // 最近一帧的语音概率(没有概率输入时恒为 0),供诊断用
    // 麦克风增益(0~2,用户手动调):只乘在输出上,判定与音量读数仍按原始输入算。改动时 10 毫秒走完 1 倍的变化,免得咔哒一声
    this.micGain = this.micGainNow = micGain;
    this.micGainStep = 1 / ms(10);
    this.reset();
  }

  setMicGain(value) {
    this.micGain = value;
  }

  // 门的状态归零(切换工作方式时);底噪估计与音量读数不清,切回来不用重新学
  reset() {
    this.speaking = this.mode === 'vad' && this.threshold === 0;
    this.gain = 0; // 门控的当前增益(0~1),逐采样向目标滑动
    this.filled = 0; // 本帧已累计的采样数
    this.energy = 0;
    this.peakProb = 0;
    this.run = 0; // 连续达标的帧数
    this.quiet = 0; // 说话中连续不达标的采样数
  }

  configure({ mode, threshold }) {
    const gating = this.gating;
    this.mode = mode;
    this.threshold = threshold;
    if (this.gating !== gating || !this.gating) this.reset();
  }

  get gating() {
    return this.mode === 'vad' && this.threshold > 0;
  }

  // 一帧(10 毫秒)结束:按均方根与语音概率更新 speaking
  decide(rms, prob) {
    this.level = rms;
    this.prob = prob;
    if (!this.gating) return;
    const { threshold, speaking } = this;
    let active, sure = false;
    if (this.hasProb) {
      // 双保险:语音概率够高,或音量明显高过底噪,满足其一就算有人声;说话中两个门限都减半(迟滞)
      const openProb = 0.35 + threshold / 30 * 0.55;
      const byProb = prob >= (speaking ? openProb * 0.5 : openProb) && rms > (speaking ? 0.0006 : 0.0012);
      const openRms = Math.max(threshold / 400, this.noiseFloor * 3.5);
      active = byProb || rms >= (speaking ? openRms * 0.5 : openRms);
      // 把握很大的一帧不用等第二帧
      sure = prob >= Math.min(0.95, openProb + 0.25) && rms > 0.002;
    } else {
      const openRms = Math.max(threshold / 600, this.noiseFloor * (1.8 + threshold / 15));
      active = rms >= (speaking ? openRms * 0.5 : openRms);
    }
    if (speaking) {
      this.quiet = active ? 0 : this.quiet + this.frame;
      if (this.quiet >= this.hold) {
        this.speaking = false;
        this.run = 0;
      }
      return;
    }
    // 没在说话时才跟踪底噪
    this.noiseFloor += (rms - this.noiseFloor) * (rms > this.noiseFloor ? this.floorUp : this.floorDown);
    // 连续两帧达标才开门,单独一帧的脉冲(敲键盘、碰麦)不算
    this.run = active ? this.run + 1 : 0;
    if (this.run >= 2 || sure) {
      this.speaking = true;
      this.quiet = 0;
    }
  }

  // input / output:等长的一段采样;prob:与 input 逐采样对齐的语音概率(没有则传 null)
  process(input, prob, output) {
    const { ring, lookahead } = this;
    for (let i = 0; i < input.length; i++) {
      const sample = input[i];
      this.energy += sample * sample;
      if (prob && prob[i] > this.peakProb) this.peakProb = prob[i];
      if (++this.filled === this.frame) {
        this.decide(Math.sqrt(this.energy / this.frame), this.peakProb);
        this.filled = this.energy = this.peakProb = 0;
      }
      // 环形缓冲里此刻要被覆盖的,正好是 32 毫秒前的采样
      const delayed = ring[this.at];
      ring[this.at] = sample;
      this.at = (this.at + 1) % lookahead;
      if (!this.gating) {
        output[i] = sample;
        continue;
      }
      if (this.speaking) this.gain = Math.min(1, this.gain + 1 / this.fadeIn);
      else this.gain = Math.max(0, this.gain - 1 / this.fadeOut);
      // 关着门时输出严格为 0,编码器才会进入静音不发包(DTX)
      output[i] = this.gain ? delayed * this.gain : 0;
    }
    // 麦克风增益:默认 1 倍时整段跳过,输出与没有这一步时逐采样相同;大于 1 倍才过软限幅
    if (this.micGain === 1 && this.micGainNow === 1) return;
    for (let i = 0; i < output.length; i++) {
      const { micGain, micGainNow: now, micGainStep: step } = this;
      if (now !== micGain) this.micGainNow = now < micGain ? Math.min(micGain, now + step) : Math.max(micGain, now - step);
      const sample = output[i] * this.micGainNow;
      output[i] = this.micGainNow > 1 ? softLimit(sample) : sample;
    }
  }
}
