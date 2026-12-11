export interface User {
  id: number;
  email: string;
}

export interface DocumentItem {
  id: number;
  family_id: string;
  name: string;
  version: number;
  status: 'processing' | 'ready' | 'failed' | 'archived';
  sha256: string;
  mime: string;
  size_bytes: number;
  page_count: number;
  unreadable_pages: number[];
  summary: string | null;
  error: string | null;
  created_at: string;
}

export type ConversationScope = 'all' | number[];

export interface ConversationItem {
  id: number;
  title: string;
  scope: ConversationScope;
  created_at: string;
}

export interface CitationItem {
  chunk_id: number;
  document_id: number;
  document_name: string;
  version: number;
  page: number;
  quote: string;
  deleted?: boolean;
}

export interface MessageItem {
  id: number;
  conversation_id: number;
  role: 'user' | 'assistant';
  content: string;
  citations: CitationItem[];
  refused: boolean;
  reduced_checking?: boolean;
  created_at: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly payload?: Record<string, unknown>
  ) {
    super(message);
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body && !(init.body instanceof FormData)
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...(init?.headers ?? {}),
    },
  });

  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new ApiError(
      res.status,
      data.error || `Request failed (${res.status})`,
      data as Record<string, unknown>
    );
  }
  return data;
}

export function uploadWithProgress(
  url: string,
  file: File,
  onProgress: (percent: number) => void
): Promise<{ document: DocumentItem }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.withCredentials = true;

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        onProgress(Math.round((evt.loaded / evt.total) * 100));
      }
    };

    xhr.onload = () => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data as { document: DocumentItem });
      } else {
        const message =
          typeof data.error === 'string' ? data.error : `Upload failed (${xhr.status})`;
        reject(new ApiError(xhr.status, message, data));
      }
    };

    xhr.onerror = () => {
      reject(new ApiError(0, 'Network error while uploading file.'));
    };

    const form = new FormData();
    form.append('file', file, file.name);
    xhr.send(form);
  });
}

export async function streamConversationMessage(
  conversationId: number,
  content: string,
  handlers: {
    onUserMessage?: (msg: MessageItem) => void;
    onProgress?: (step: string, label: string) => void;
    onAssistantMessage?: (msg: MessageItem) => void;
  }
): Promise<void> {
  const res = await fetch(`/api/conversations/${conversationId}/messages`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });

  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, data.error || `Request failed (${res.status})`);
  }

  if (!res.body) {
    throw new ApiError(500, 'Empty response stream from server.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchBlock = (block: string) => {
    const lines = block.split('\n');
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    const payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    if (eventName === 'user_message' && payload.message) {
      handlers.onUserMessage?.(payload.message as MessageItem);
    } else if (eventName === 'progress') {
      handlers.onProgress?.(String(payload.step || ''), String(payload.label || ''));
    } else if (eventName === 'message' && payload.message) {
      handlers.onAssistantMessage?.(payload.message as MessageItem);
    } else if (eventName === 'error') {
      throw new ApiError(500, String(payload.error || 'Answer generation failed.'));
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 2);
      if (block) {
        dispatchBlock(block);
      }
    }
  }

  if (buffer.trim()) {
    dispatchBlock(buffer.trim());
  }
}

export const api = {
  getMe: () => requestJson<{ user: User }>('/api/me'),
  signup: (email: string, password: string) =>
    requestJson<{ user: User }>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  login: (email: string, password: string) =>
    requestJson<{ user: User }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logout: () =>
    requestJson<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
    }),
  deleteAccount: () =>
    requestJson<{ ok: boolean }>('/api/me', {
      method: 'DELETE',
    }),
  listDocuments: () => requestJson<{ documents: DocumentItem[] }>('/api/documents'),
  retryDocument: (id: number) =>
    requestJson<{ document: DocumentItem }>(`/api/documents/${id}/retry`, {
      method: 'POST',
    }),
  deleteDocument: (id: number, allVersions = false) =>
    requestJson<{ ok: boolean }>(`/api/documents/${id}${allVersions ? '?family=true' : ''}`, {
      method: 'DELETE',
    }),
  listConversations: () =>
    requestJson<{ conversations: ConversationItem[] }>('/api/conversations'),
  createConversation: (scope: ConversationScope = 'all', title?: string) =>
    requestJson<{ conversation: ConversationItem }>('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ scope, ...(title ? { title } : {}) }),
    }),
  getConversation: (id: number) =>
    requestJson<{ conversation: ConversationItem; messages: MessageItem[] }>(
      `/api/conversations/${id}`
    ),
  deleteConversation: (id: number) =>
    requestJson<{ ok: boolean }>(`/api/conversations/${id}`, {
      method: 'DELETE',
    }),
};
