import { describe, expect, it, vi } from 'vitest';
import { bindFace } from './face';

function model(ids: string[]) {
  return {
    getParameterCount: () => ids.length,
    getParameterIndex: vi.fn((id: string) => ids.includes(id) ? ids.indexOf(id) :
      id.startsWith('ParamEye') ? -1 : ids.length + 1),
    setParameterValueByIndex: vi.fn(),
    addParameterValueByIndex: vi.fn(),
  };
}

describe('Live2D facial parameters', () => {
  it('only binds channels that exist and clamps the independent mouth opening', () => {
    const core = model(['ParamMouthOpenY','ParamBrowLY']);
    const update = bindFace(core);
    const lookups = core.getParameterIndex.mock.calls.length;
    update(2, 'surprised', 0);
    update(-1, 'surprised', 600);
    expect(core.setParameterValueByIndex.mock.calls).toEqual([[0,1],[0,0]]);
    expect(core.addParameterValueByIndex.mock.calls).toEqual([[1,0.6]]);
    expect(core.getParameterIndex).toHaveBeenCalledTimes(lookups);
  });
  it('blends expressions over time and releases the motion pose when neutral', () => {
    const core = model(['ParamAngleZ']);
    const update = bindFace(core);
    update(1, 'neutral', 0);
    update(1, 'curious', 40);
    const angle = core.addParameterValueByIndex.mock.calls[0][1];
    expect(angle).toBeLessThan(0);
    expect(angle).toBeGreaterThan(-5);
    update(0, 'curious', 1000);
    expect(core.addParameterValueByIndex).toHaveBeenLastCalledWith(0,-5);
    update(0, 'neutral', 2000);
    expect(core.addParameterValueByIndex).toHaveBeenCalledTimes(2);
    expect(core.setParameterValueByIndex).not.toHaveBeenCalled();
  });
});
