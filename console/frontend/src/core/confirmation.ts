type Request = { message: string; resolve: (approved: boolean) => void };

let current: Request | null = null;
const listeners = new Set<() => void>();

export function pendingConfirmation() {
  return current;
}

export function subscribeConfirmation(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function confirmDiscard(message: string): Promise<boolean> {
  if (current) return Promise.resolve(false);
  return new Promise((resolve) => {
    current = { message, resolve };
    listeners.forEach((listener) => listener());
  });
}

export function settleConfirmation(approved: boolean, request = current) {
  if (!request || current !== request) return;
  current = null;
  listeners.forEach((listener) => listener());
  request.resolve(approved);
}
