import type { TaskService } from '../../../../../customization/contract';

// Keep the page and button captions in the editor when switching to direct calls.
// They must not affect API case identity or appear in the submitted API task.
export type ServiceDraft = TaskService & { apiOnly?: true };

export function activeService(service: ServiceDraft): TaskService {
  if (!service.apiOnly) return service;
  const { apiOnly, browser, routes, ...rest } = service;
  return { ...rest, routes: routes.map(({ label, ...route }) => route) };
}

export function browserMode(service: ServiceDraft | undefined, enabled: boolean): ServiceDraft {
  const { apiOnly, ...draft } = service ?? { routes: [{ method: 'GET', path: '', response: '' }] };
  return enabled ? { ...draft, browser: draft.browser ?? { title: '' } } : { ...draft, apiOnly: true };
}
