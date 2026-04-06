"use client";

import { useCallback, useEffect, useRef, useState } from "react";

function getWsUrl(): string {
  const envUrl = process.env.NEXT_PUBLIC_WS_URL;
  if (envUrl) return envUrl;
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/ws`;
}

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

interface UseWebSocketOptions {
  /** Called every time a connection opens (including reconnects). Use to re-send join messages. */
  onOpen: (ws: WebSocket) => void;
  /** Called with each parsed incoming message. */
  onMessage: (msg: unknown) => void;
}

interface UseWebSocketResult {
  connected: boolean;
  reconnecting: boolean;
  /** Send a JSON string. No-ops if the socket isn't open. */
  send: (data: string) => void;
}

export function useWebSocket({
  onOpen,
  onMessage,
}: UseWebSocketOptions): UseWebSocketResult {
  const wsRef = useRef<WebSocket | null>(null);
  const [connected, setConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);

  // Stable refs so callbacks never trigger re-creates
  const onOpenRef = useRef(onOpen);
  const onMessageRef = useRef(onMessage);
  useEffect(() => { onOpenRef.current = onOpen; });
  useEffect(() => { onMessageRef.current = onMessage; });

  const unmountedRef = useRef(false);
  const backoffRef = useRef(INITIAL_BACKOFF_MS);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const connect = useCallback((): void => {
    if (unmountedRef.current) return;

    let ws: WebSocket;
    try {
      ws = new WebSocket(getWsUrl());
    } catch (e) {
      console.error("[ws] Failed to create WebSocket", e);
      return;
    }
    wsRef.current = ws;

    ws.addEventListener("open", () => {
      if (unmountedRef.current) { ws.close(); return; }
      backoffRef.current = INITIAL_BACKOFF_MS;
      setConnected(true);
      setReconnecting(false);
      onOpenRef.current(ws);
    });

    ws.addEventListener("message", (ev) => {
      if (unmountedRef.current) return;
      onMessageRef.current(JSON.parse(String(ev.data)));
    });

    const scheduleReconnect = (): void => {
      if (unmountedRef.current) return;
      setConnected(false);
      setReconnecting(true);
      const delay = backoffRef.current;
      backoffRef.current = Math.min(backoffRef.current * 2, MAX_BACKOFF_MS);
      reconnectTimerRef.current = setTimeout(() => {
        if (!unmountedRef.current) connect();
      }, delay);
    };

    ws.addEventListener("close", scheduleReconnect);
    // "error" is always followed by "close", so we let close handle reconnection
    ws.addEventListener("error", () => {});
  }, []); // stable — only created once

  useEffect(() => {
    unmountedRef.current = false;
    connect();
    return () => {
      unmountedRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setConnected(false);
      setReconnecting(false);
    };
  }, [connect]);

  const send = useCallback((data: string): void => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(data);
    }
  }, []);

  return { connected, reconnecting, send };
}
