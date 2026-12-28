import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@viddock/shared';
import { NativeClient, nativeClient } from '../src/background/native_client.ts';
import { setupChromeMock } from './mocks/chrome.ts';

describe('NativeClient reconnect hardening', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(() => {
    vi.useFakeTimers();
    mockEnv = setupChromeMock();
    nativeClient.disconnect();
  });

  afterEach(() => {
    vi.clearAllTimers();
    nativeClient.disconnect();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('clears a dead port after handshake timeout and schedules a fresh connection', async () => {
    const client = new NativeClient();
    const firstPort = mockEnv.getNativePort()!;
    expect(firstPort.messagesSent[0]?.type).toBe('hello');

    const pending = client.sendRequest({ type: 'diagnostics' }, 60_000);
    const pendingRejection = expect(pending).rejects.toThrow(/timed out/);

    await vi.advanceTimersByTimeAsync(10_100);
    await pendingRejection;

    const afterTimeout = client.getStatus();
    expect(afterTimeout.connected).toBe(false);
    expect(afterTimeout.error).toContain('timed out');

    // The timed-out port must not block connect() forever.
    await vi.advanceTimersByTimeAsync(2_000);

    const secondPort = mockEnv.getNativePort()!;
    expect(secondPort).not.toBe(firstPort);
    expect(secondPort.messagesSent[0]?.type).toBe('hello');
    expect(client.getStatus().connected).toBe(false);

    client.disconnect();
  });

  it('stays disconnected on protocol mismatch and does not auto-reconnect', async () => {
    const connectSpy = vi.spyOn(mockEnv.mockChrome.runtime, 'connectNative');
    const client = new NativeClient();
    const port = mockEnv.getNativePort()!;
    expect(connectSpy).toHaveBeenCalledTimes(1);

    port.simulateReceive({
      type: 'reply',
      id: port.messagesSent[0]?.id || '',
      ok: true,
      data: {
        protocol: PROTOCOL_VERSION - 1,
        version: '1.0.0',
        platform: 'linux',
        defaultOutputDir: '/tmp',
      },
    });
    await vi.advanceTimersByTimeAsync(0);

    const status = client.getStatus();
    expect(status.connected).toBe(false);
    expect(status.error).toBe(
      `Companion host protocol v${PROTOCOL_VERSION - 1} incompatible (need v${PROTOCOL_VERSION}). Reinstall/update the companion host.`,
    );

    await vi.advanceTimersByTimeAsync(60_000);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(client.getStatus().connected).toBe(false);

    // disconnect() clears the incompatible latch, allowing an explicit retry after reinstall/update.
    client.disconnect();
    client.connect();
    expect(connectSpy).toHaveBeenCalledTimes(2);
    expect(mockEnv.getNativePort()).not.toBe(port);

    client.disconnect();
  });

  it('reconnectNow clears the protocol-mismatch latch and picks up an updated host', async () => {
    const connectSpy = vi.spyOn(mockEnv.mockChrome.runtime, 'connectNative');
    const client = new NativeClient();
    const firstPort = mockEnv.getNativePort()!;
    expect(connectSpy).toHaveBeenCalledTimes(1);

    firstPort.simulateReceive({
      type: 'reply',
      id: firstPort.messagesSent[0]?.id || '',
      ok: true,
      data: {
        protocol: PROTOCOL_VERSION - 1,
        version: '1.0.0',
        platform: 'linux',
        defaultOutputDir: '/tmp',
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getStatus().connected).toBe(false);

    // The latch would normally stop all retries; the watchdog uses reconnectNow() instead.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    client.reconnectNow();
    expect(connectSpy).toHaveBeenCalledTimes(2);

    const secondPort = mockEnv.getNativePort()!;
    expect(secondPort).not.toBe(firstPort);
    expect(secondPort.messagesSent[0]?.type).toBe('hello');

    secondPort.simulateReceive({
      type: 'reply',
      id: secondPort.messagesSent[0]?.id || '',
      ok: true,
      data: {
        protocol: PROTOCOL_VERSION,
        version: '2.0.0',
        platform: 'linux',
        defaultOutputDir: '/tmp',
      },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(client.getStatus().connected).toBe(true);
    expect(client.getStatus().version).toBe('2.0.0');

    client.disconnect();
  });

  it('reconnectNow replaces a live port and rejects its pending requests', async () => {
    const connectSpy = vi.spyOn(mockEnv.mockChrome.runtime, 'connectNative');
    const client = new NativeClient();
    const firstPort = mockEnv.getNativePort()!;

    const pending = client.sendRequest({ type: 'diagnostics' }, 60_000);
    const pendingRejection = expect(pending).rejects.toThrow(/Reconnecting/);

    client.reconnectNow();
    await pendingRejection;

    expect(connectSpy).toHaveBeenCalledTimes(2);
    expect(mockEnv.getNativePort()).not.toBe(firstPort);

    client.disconnect();
  });

  it('ignores a late hello reply from an old port after reconnecting', async () => {
    const client = new NativeClient();
    const firstPort = mockEnv.getNativePort()!;
    const firstHelloId = firstPort.messagesSent[0]?.id || '';

    await vi.advanceTimersByTimeAsync(10_100);
    await vi.advanceTimersByTimeAsync(2_000);

    const secondPort = mockEnv.getNativePort()!;
    expect(secondPort).not.toBe(firstPort);

    // Late reply from the dead port must not mark the new/stale client connected.
    firstPort.simulateReceive({
      type: 'reply',
      id: firstHelloId,
      ok: true,
      data: {
        protocol: PROTOCOL_VERSION,
        version: '1.0.0',
        platform: 'linux',
        defaultOutputDir: '/tmp',
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getStatus().connected).toBe(false);

    // Completing the current connection's handshake works normally.
    secondPort.simulateReceive({
      type: 'reply',
      id: secondPort.messagesSent[0]?.id || '',
      ok: true,
      data: {
        protocol: PROTOCOL_VERSION,
        version: '1.0.1',
        platform: 'linux',
        defaultOutputDir: '/tmp',
      },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(client.getStatus().connected).toBe(true);
    expect(client.getStatus().version).toBe('1.0.1');
    expect(client.getStatus().protocol).toBe(PROTOCOL_VERSION);

    client.disconnect();
  });
});
