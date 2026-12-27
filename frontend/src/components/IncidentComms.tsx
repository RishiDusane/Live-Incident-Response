import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Audience, IncidentState } from '@cockpit/protocol';
import { audienceVisible } from '@cockpit/protocol';
import { config } from '../config';

type OutboxKind = 'message' | 'order';

interface OutboxItem {
  clientId: string;
  kind: OutboxKind;
  text: string;
  audience: Audience;
}

interface Props {
  incidentId: string;
  token: string;
  participantId: string;
  state: IncidentState;
  socketConnected: boolean;
  onState: (state: IncidentState) => void;
}

function outboxKey(incidentId: string): string {
  return `lir-outbox:${incidentId}`;
}

function readOutbox(incidentId: string): { items: OutboxItem[]; error: string } {
  const raw = localStorage.getItem(outboxKey(incidentId));
  if (!raw) return { items: [], error: '' };
  try {
    const items = JSON.parse(raw) as OutboxItem[];
    if (!Array.isArray(items) || !items.every((item) =>
      typeof item?.clientId === 'string' &&
      (item.kind === 'message' || item.kind === 'order') &&
      typeof item.text === 'string' &&
      !!item.audience &&
      ['all', 'direct', 'group'].includes(item.audience.type),
    )) {
      return { items: [], error: 'Saved offline messages are invalid and were left untouched.' };
    }
    return { items, error: '' };
  } catch {
    return { items: [], error: 'Saved offline messages could not be read and were left untouched.' };
  }
}

export function IncidentComms({ incidentId, token, participantId, state, socketConnected, onState }: Props) {
  const [initialOutbox] = useState(() => readOutbox(incidentId));
  const [outbox, setOutbox] = useState(initialOutbox.items);
  const outboxRef = useRef(outbox);
  const flushing = useRef(false);
  const [messageText, setMessageText] = useState('');
  const [orderText, setOrderText] = useState('');
  const [audienceMode, setAudienceMode] = useState<'all' | 'selected'>('all');
  const [selectedRecipients, setSelectedRecipients] = useState<string[]>([]);
  const [online, setOnline] = useState(navigator.onLine);
  const [notice, setNotice] = useState(initialOutbox.error);
  const activeParticipants = state.participants.filter((person) => person.leftAt === null && person.id !== participantId);

  useEffect(() => {
    const becameOnline = () => setOnline(true);
    const wentOffline = () => setOnline(false);
    window.addEventListener('online', becameOnline);
    window.addEventListener('offline', wentOffline);
    return () => {
      window.removeEventListener('online', becameOnline);
      window.removeEventListener('offline', wentOffline);
    };
  }, []);

  function saveOutbox(next: OutboxItem[]) {
    try {
      localStorage.setItem(outboxKey(incidentId), JSON.stringify(next));
      outboxRef.current = next;
      setOutbox(next);
      return true;
    } catch (reason) {
      setNotice(reason instanceof Error ? `Offline message could not be saved: ${reason.message}` : 'Offline message could not be saved.');
      return false;
    }
  }

  async function send(item: OutboxItem): Promise<void> {
    const endpoint = item.kind === 'message' ? 'messages' : 'orders';
    const response = await fetch(`${config.apiUrl}/api/incidents/${incidentId}/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(item),
    });
    const result = await response.json() as { state?: IncidentState; error?: string };
    if (!response.ok || !result.state) throw new Error(result.error ?? `Request failed (${response.status})`);
    onState(result.state);
  }

  useEffect(() => {
    if (!socketConnected || !online || state.status !== 'live' || flushing.current || outboxRef.current.length === 0) return;
    let active = true;
    flushing.current = true;
    void (async () => {
      try {
        while (active && outboxRef.current.length > 0) {
          const item = outboxRef.current[0];
          await send(item);
          if (!saveOutbox(outboxRef.current.slice(1))) return;
        }
        if (active) setNotice('');
      } catch (reason) {
        if (active) setNotice(reason instanceof Error ? `Offline resend paused: ${reason.message}` : 'Offline resend paused.');
      } finally {
        flushing.current = false;
      }
    })();
    return () => {
      active = false;
    };
  }, [incidentId, token, socketConnected, online, state.status]);

  function currentAudience(): Audience | null {
    if (audienceMode === 'all') return { type: 'all' };
    const ids = selectedRecipients.filter((id) => activeParticipants.some((person) => person.id === id));
    return ids.length > 0 ? { type: 'group', participantIds: ids } : null;
  }

  async function submit(kind: OutboxKind, event: FormEvent) {
    event.preventDefault();
    const text = kind === 'message' ? messageText.trim() : orderText.trim();
    const audience = currentAudience();
    if (!text || !audience) {
      setNotice(!audience ? 'Select at least one recipient.' : 'Enter a message.');
      return;
    }
    const item: OutboxItem = { clientId: crypto.randomUUID(), kind, text, audience };
    if (kind === 'message') setMessageText('');
    else setOrderText('');
    try {
      await send(item);
      setNotice(kind === 'order' ? 'Urgent order sent.' : 'Message sent.');
    } catch {
      if (saveOutbox([...outboxRef.current, item])) setNotice('Offline. Saved to this device and will resend when connected.');
    }
  }

  async function acknowledge(orderId: string) {
    try {
      const response = await fetch(`${config.apiUrl}/api/incidents/${incidentId}/orders/${encodeURIComponent(orderId)}/ack`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ clientId: crypto.randomUUID() }),
      });
      const result = await response.json() as { state?: IncidentState; error?: string };
      if (!response.ok || !result.state) throw new Error(result.error ?? `Request failed (${response.status})`);
      onState(result.state);
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : 'Order acknowledgement failed.');
    }
  }

  return (
    <section className="incident-panel" aria-labelledby="comms-title" data-testid="incident-comms">
      <h2 id="comms-title">Messages and urgent orders</h2>
      <label className="incident-comms-label">
        Recipients
        <select data-testid="comms-audience-mode" value={audienceMode} onChange={(event) => setAudienceMode(event.target.value as 'all' | 'selected')}>
          <option value="all">Everyone</option>
          <option value="selected">Selected people</option>
        </select>
      </label>
      {audienceMode === 'selected' && (
        <fieldset className="incident-recipient-list" data-testid="comms-recipients">
          <legend>Select recipients</legend>
          {activeParticipants.map((person) => (
            <label key={person.id}>
              <input
                type="checkbox"
                data-testid={`comms-recipient-${person.id}`}
                checked={selectedRecipients.includes(person.id)}
                onChange={(event) => setSelectedRecipients((current) =>
                  event.target.checked ? [...current, person.id] : current.filter((id) => id !== person.id),
                )}
              />
              {person.name} · {person.role}
            </label>
          ))}
        </fieldset>
      )}
      <form className="incident-comms-form" onSubmit={(event) => void submit('message', event)}>
        <label htmlFor="incident-message-text">Message</label>
        <textarea id="incident-message-text" data-testid="incident-message-text" maxLength={2000} value={messageText} onChange={(event) => setMessageText(event.target.value)} />
        <button className="btn btn-small" data-testid="send-message" type="submit" disabled={state.status !== 'live'}>Send message</button>
      </form>
      <ul className="incident-message-list" data-testid="incident-messages">
        {state.messages.map((message) => {
          const sender = state.participants.find((person) => person.id === message.fromId)?.name ?? 'Responder';
          const recipients = state.participants.filter((person) => person.id !== message.fromId && person.leftAt === null && audienceVisible(message.audience, person.id));
          const delivered = recipients.filter((person) => message.deliveredTo.includes(person.id)).length;
          return (
            <li key={message.id} data-testid={`message-${message.id}`} data-client-id={message.clientId}>
              <strong>{sender}</strong><span>{message.text}</span>
              <small data-testid={`message-delivery-${message.id}`}>{recipients.length === 0 ? 'No recipients' : `Delivered ${delivered}/${recipients.length}`}</small>
            </li>
          );
        })}
      </ul>
      <form className="incident-comms-form urgent-order-form" onSubmit={(event) => void submit('order', event)}>
        <label htmlFor="incident-order-text">Urgent order</label>
        <textarea id="incident-order-text" data-testid="incident-order-text" maxLength={1000} value={orderText} onChange={(event) => setOrderText(event.target.value)} />
        <button className="btn btn-danger btn-small" data-testid="send-order" type="submit" disabled={state.status !== 'live'}>Send urgent order</button>
      </form>
      <ul className="incident-message-list" data-testid="incident-orders">
        {state.orders.map((order) => {
          const sender = state.participants.find((person) => person.id === order.fromId)?.name ?? 'Responder';
          const recipients = state.participants.filter((person) => person.id !== order.fromId && person.leftAt === null && audienceVisible(order.audience, person.id));
          const received = recipients.filter((person) => order.receivedBy.includes(person.id)).length;
          const canAcknowledge = order.fromId !== participantId && audienceVisible(order.audience, participantId);
          return (
            <li key={order.id} data-testid={`order-${order.id}`} data-order-id={order.id}>
              <strong>{sender} · Urgent</strong><span>{order.text}</span>
              <small data-testid={`order-delivery-${order.id}`}>Received {received}/{recipients.length}; acknowledged {order.ackedBy.length}</small>
              {canAcknowledge && (
                <button
                  className="btn btn-small"
                  data-testid={`ack-order-${order.id}`}
                  type="button"
                  disabled={state.status !== 'live' || order.ackedBy.includes(participantId)}
                  onClick={() => void acknowledge(order.id)}
                >
                  {order.ackedBy.includes(participantId) ? 'Acknowledged' : 'Acknowledge'}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {outbox.length > 0 && (
        <p data-testid="offline-outbox" data-count={outbox.length}>
          {outbox.length} item{outbox.length === 1 ? '' : 's'} waiting to resend.
        </p>
      )}
      {notice && <p className="incident-muted" role="status" data-testid="comms-notice">{notice}</p>}
    </section>
  );
}
