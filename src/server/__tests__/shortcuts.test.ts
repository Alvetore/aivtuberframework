import { createRequire } from 'node:module';
import { describe,expect,it,vi } from 'vitest';
const {createShortcuts}=createRequire(import.meta.url)('../../electron/shortcuts.cjs');
describe('global shortcut lifecycle',()=>{
  it('releases only studio accelerators on conflict',()=>{
    const api={register:vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false),unregister:vi.fn()};
    const keys=createShortcuts(api,vi.fn());
    expect(keys.enable(true)).toMatchObject({enabled:false,conflict:'Ctrl+Alt+F9'});
    expect(api.unregister.mock.calls).toEqual([['Ctrl+Alt+F8']]);
  });
  it('suppresses repeat and unregisters all three on disable',()=>{
    const api={register:vi.fn(()=>true),unregister:vi.fn()};
    const dispatch=vi.fn();
    const keys=createShortcuts(api,dispatch);
    expect(keys.enable(true).enabled).toBe(true);
    const hit=(api.register.mock.calls as unknown as [string,()=>void][])[0][1];
    hit();hit();expect(dispatch.mock.calls).toEqual([['pause']]);
    keys.enable(false);keys.clear();expect(api.unregister).toHaveBeenCalledTimes(3);
  });
});
