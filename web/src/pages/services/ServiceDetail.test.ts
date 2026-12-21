import { createElement, type MouseEventHandler } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServiceView } from '@shared/api';
import { setLanguage, t } from '@/i18n';
import type { ButtonProps, ButtonLinkProps } from '@/ui/Button';
import { ServiceDetail } from './ServiceDetail';

const { copy, clicks } = vi.hoisted(() => ({
  copy: vi.fn(),
  clicks: [] as MouseEventHandler<HTMLButtonElement>[],
}));
vi.mock('@/boot', () => ({ useFeatures: () => ({ activity: false, containers: false }) }));
vi.mock('@/lib/prefs', () => ({ usePrefs: () => ({ favorites: [] }), toggleFavorite: vi.fn() }));
vi.mock('./useCopyAddress', () => ({ useCopyAddress: () => copy }));
vi.mock('./ServiceStatus', () => ({ ServiceStatus: () => null }));
vi.mock('@/shell/ShellContext', () => ({ useShell: () => ({ setCollapsedTitle: vi.fn() }) }));
vi.mock('@/ui/Button', async (importOriginal) => {
  const { Button } = await importOriginal<typeof import('@/ui/Button')>();
  return {
    Button: (props: ButtonProps | ButtonLinkProps) => {
      if (props.href === undefined && props.onClick) clicks.push(props.onClick);
      return createElement(Button, props);
    },
  };
});

const service: ServiceView = {
  id: 'media',
  name: 'Media',
  description: '',
  category: null,
  icon: 'generic',
  iconUrl: null,
  url: 'https://media.example.com',
  state: 'up',
  monitored: true,
  stateDetail: null,
  containers: [],
  probe: null,
  cpuPercent: 0,
  memoryBytes: 0,
  uptime: null,
  badges: [],
  metrics: [],
  core: false,
  integration: null,
};
const lan = { url: 'http://192.168.1.3:8096', stale: false, updatedAt: null };
const render = (overrides: Partial<ServiceView> = {}) =>
  renderToStaticMarkup(
    createElement(ServiceDetail, {
      service: { ...service, ...overrides },
      fetchedAt: null,
      status: 'ready',
    }),
  );

beforeEach(() => {
  setLanguage('en');
  clicks.length = 0;
  copy.mockReset();
  vi.stubGlobal('window', { location: { hostname: 'orbis.example.com' } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('service home address', () => {
  it.each(['en', 'it'] as const)('renders a new-tab link and copy action in %s', (language) => {
    setLanguage(language);
    const html = render({ lan });
    expect(html).toContain(t('services.detail.lan'));
    expect(html).toContain(`href="${lan.url}" target="_blank" rel="noopener noreferrer"`);
    expect(html.split(`>${t('services.detail.copy')}<`).length - 1).toBe(2);
    expect(html).toContain(`aria-label="${t('services.detail.copyLan')}"`);
  });

  it('passes the LAN URL to the shared copy helper', () => {
    render({ lan });
    clicks.at(-1)!({} as Parameters<MouseEventHandler<HTMLButtonElement>>[0]);
    expect(copy).toHaveBeenCalledWith(lan.url, service.name);
  });

  it.each(['en', 'it'] as const)(
    'shows a muted stale hint with the report time in %s',
    (language) => {
      setLanguage(language);
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-16T10:20:00Z'));
      const html = render({ lan: { ...lan, stale: true, updatedAt: '2026-12-16T10:00:00Z' } });
      expect(html).toContain(language === 'en' ? 'Not updated for 20' : 'Non aggiornato da 20');
      expect(html).toContain('dateTime="2026-12-16T10:00:00Z"');
    },
  );

  it('omits the row without LAN data and omits the stale hint for fresh data', () => {
    expect(render()).not.toContain(t('services.detail.lan'));
    expect(render({ lan })).not.toContain('Not updated for');
  });

  it('shows the home address even for a service without a main URL', () => {
    expect(render({ url: null, lan })).toContain(`href="${lan.url}"`);
  });
});
