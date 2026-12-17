import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLanguage, t } from '@/i18n';
import { useCopyAddress } from './useCopyAddress';

const { show } = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock('@/ui/Toast', () => ({ useToast: () => ({ show }) }));

const capture = vi.fn<(copy: ReturnType<typeof useCopyAddress>) => void>();
const copy = (address: string, name: string) => capture.mock.calls[0]![0](address, name);
function Harness() {
  capture(useCopyAddress());
  return null;
}
const address = 'http://192.168.1.3:8096';
const field = {
  value: '',
  setAttribute: vi.fn(),
  style: { cssText: '' },
  select: vi.fn(),
  remove: vi.fn(),
};
const execCommand = vi.fn();

beforeEach(() => {
  setLanguage('en');
  vi.clearAllMocks();
  execCommand.mockReturnValue(true);
  vi.stubGlobal('document', {
    createElement: vi.fn(() => field),
    body: { append: vi.fn() },
    execCommand,
  });
  renderToStaticMarkup(createElement(Harness));
});
afterEach(() => vi.unstubAllGlobals());

describe('copy address', () => {
  it('copies any supplied string through the secure clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await copy(address, 'Media');
    expect(writeText).toHaveBeenCalledWith(address);
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({ message: t('services.copied', { name: 'Media' }), tone: 'ok' }),
    );
    expect(execCommand).not.toHaveBeenCalled();
  });

  it.each([undefined, { writeText: vi.fn().mockRejectedValue(new Error('denied')) }])(
    'uses the plain-HTTP fallback when the clipboard is unavailable or denied (%j)',
    async (clipboard) => {
      vi.stubGlobal('navigator', { clipboard });
      await copy(address, 'Media');
      expect(field.value).toBe(address);
      expect(field.select).toHaveBeenCalled();
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(field.remove).toHaveBeenCalled();
    },
  );

  it('reports fallback failure with the address and always removes the textarea', async () => {
    vi.stubGlobal('navigator', {});
    execCommand.mockImplementationOnce(() => {
      throw new Error('denied');
    });
    await copy(address, 'Media');
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({ message: t('services.copyFailed', { address }), tone: 'crit' }),
    );
    expect(field.remove).toHaveBeenCalled();
  });
});
