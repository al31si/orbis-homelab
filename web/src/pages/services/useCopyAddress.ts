import { useCallback } from 'react';
import { t } from '@/i18n';
import { useToast } from '@/ui/Toast';

/** `navigator.clipboard` only exists in secure contexts; the LAN listener is plain http. */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* permission denied: fall through to the legacy path */
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
  }
}

/** Copies any resolved address and confirms with a toast. */
export function useCopyAddress(): (address: string, name: string) => Promise<void> {
  const toast = useToast();
  return useCallback(
    async (address, name) => {
      const copied = await writeClipboard(address);
      toast.show(
        copied
          ? {
              id: 'copy-address',
              message: t('services.copied', { name }),
              tone: 'ok',
            }
          : { id: 'copy-address', message: t('services.copyFailed', { address }), tone: 'crit' },
      );
    },
    [toast],
  );
}
