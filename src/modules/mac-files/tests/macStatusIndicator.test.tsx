import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MacStatusIndicator } from '@/modules/mac-files/MacStatusIndicator';
import { useMacStatus } from '@/modules/mac-files/hooks/useMacStatus';
import { getMacText } from '@/modules/mac-files/utils/macText';
import type * as MacTextModule from '@/modules/mac-files/utils/macText';

vi.mock('@/modules/mac-files/hooks/useMacStatus', () => ({
  useMacStatus: vi.fn(),
}));

vi.mock('@/modules/mac-files/utils/macText', async (importOriginal) => {
  const actual = await importOriginal<typeof MacTextModule>();
  return { ...actual, useMacText: () => actual.getMacText('en') };
});

const text = getMacText('en');
const refresh = vi.fn(async () => undefined);

function showState(state: ReturnType<typeof useMacStatus>['state']) {
  vi.mocked(useMacStatus).mockReturnValue({ state, roots: [], refresh });
}

beforeEach(() => {
  refresh.mockClear();
});

describe('MacStatusIndicator', () => {
  it('shows an online Mac and refreshes on click', () => {
    showState('online');
    render(<MacStatusIndicator />);

    const button = screen.getByRole('button', { name: `${text.online} · ${text.refresh}` });
    expect(button.querySelector('.bg-green-500')).not.toBeNull();
    fireEvent.click(button);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it.each([
    ['checking', text.checking, '.bg-yellow-400'],
    ['offline', text.offline, '.bg-red-500'],
    ['auth_failed', text.authFailed, '.bg-red-500'],
  ] as const)('exposes the %s state through its label and status dot', (state, description, dotClass) => {
    showState(state);
    render(<MacStatusIndicator />);

    const button = screen.getByRole('button', { name: `${description} · ${text.refresh}` });
    expect(button.getAttribute('title')).toBe(`${description} · ${text.refresh}`);
    expect(button.querySelector(dotClass)).not.toBeNull();
  });

  it('stays hidden when the Mac integration is not configured', () => {
    showState('disabled');
    const { container } = render(<MacStatusIndicator />);

    expect(container.firstChild).toBeNull();
  });
});
