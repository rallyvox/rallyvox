// 自由说话门控的音频线程部分:把麦克风采样交给 VadGate(判定与放行都在这里完成,不受页面主线程定时器降频影响),
// 门的开关立即回报主线程,音量读数约 43 毫秒回报一次。
// 输入:第 1 声道是音频;上游是 RNNoise 节点时第 2 声道是与音频逐采样对齐的语音概率。输出:单声道(已乘上麦克风增益)。
import { VadGate } from './vad-core.js';

class VadGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { hasProb, mode, threshold, micGain = 1 } = options.processorOptions || {};
    this.gate = new VadGate({ sampleRate, hasProb: Boolean(hasProb), micGain });
    // 初始工作方式随节点一起给,不等后面的消息(否则建好到消息送达之间会先按直通跑一小段)
    if (mode) this.gate.configure({ mode, threshold });
    this.speaking = false; // 已回报给主线程的状态;常开时一开始就是真,第一次 process 会补报
    this.sinceMeter = 0;
    this.alive = true;
    // 用 onmessage 赋值(会自动启动端口),不要用 addEventListener:那样不调 start() 就收不到消息
    this.port.onmessage = event => {
      if (event.data === 'destroy') this.alive = false;
      else if (event.data?.type === 'micGain') this.gate.setMicGain(event.data.value);
      else if (event.data?.type === 'config') {
        this.gate.configure(event.data);
        this.report();
      }
    };
  }

  report() {
    if (this.gate.speaking === this.speaking) return;
    this.speaking = this.gate.speaking;
    // 带上判定那一帧的音量与语音概率,诊断时能看出这次开门靠的是哪一个
    this.port.postMessage({ type: 'vad', speaking: this.speaking, level: this.gate.level, prob: this.gate.prob });
  }

  process(inputs, outputs) {
    if (!this.alive) return false; // 结束生命周期
    this.report();
    const input = inputs[0];
    if (!input?.[0]) return true; // 还没接上输入:输出保持静音
    this.gate.process(input[0], this.gate.hasProb ? input[1] || null : null, outputs[0][0]);
    this.report();
    this.sinceMeter += input[0].length;
    if (this.sinceMeter >= 2048) {
      this.sinceMeter = 0;
      this.port.postMessage({ type: 'meter', level: this.gate.level, prob: this.gate.prob });
    }
    return true;
  }
}

registerProcessor('rallyvox-vad-gate', VadGateProcessor);
