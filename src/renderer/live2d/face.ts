import type { Cubism4InternalModel } from 'pixi-live2d-display/cubism4';
import type { Expression } from '../../shared/product';

type Core = Pick<Cubism4InternalModel['coreModel'], 'getParameterIndex' | 'getParameterCount' |
  'setParameterValueByIndex' | 'addParameterValueByIndex'>;

const offsets = {
  ParamMouthForm: {neutral:0, smile:0.65, curious:0.08, surprised:-0.2},
  ParamBrowLY: {neutral:0, smile:0.12, curious:0.45, surprised:0.6},
  ParamBrowRY: {neutral:0, smile:0.12, curious:-0.05, surprised:0.6},
  ParamEyeLSmile: {neutral:0, smile:0.5, curious:0, surprised:0},
  ParamEyeRSmile: {neutral:0, smile:0.5, curious:0, surprised:0},
  ParamAngleZ: {neutral:0, smile:1.6, curious:-5, surprised:0},
};

export function bindFace(core: Core) {
  // Cubism returns a synthetic index beyond the parameter array for missing IDs.
  const count = core.getParameterCount();
  const mouth = core.getParameterIndex('ParamMouthOpenY');
  const channels = Object.entries(offsets)
    .map(([id, pose]) => ({index:core.getParameterIndex(id), pose, value:0}))
    .filter(({index}) => index >= 0 && index < count);
  let previous: number | undefined;
  return (mouthOpen: number, expression: Expression, now: number) => {
    const dt = previous === undefined ? 0 : Math.max(0, now - previous);
    previous = now;
    if (mouth >= 0 && mouth < count) core.setParameterValueByIndex(mouth, Math.min(1,Math.max(0,mouthOpen)));
    // Cubism restores its motion parameters after model.update(). Blend only our
    // offsets here, after the motion and physics passes, without changing the saved pose.
    const blend = 1 - Math.exp(-dt / 85);
    for (const channel of channels) {
      const target = channel.pose[expression];
      channel.value += (target - channel.value) * blend;
      if (Math.abs(target - channel.value) < 0.001) channel.value = target;
      if (channel.value) core.addParameterValueByIndex(channel.index,channel.value);
    }
  };
}
