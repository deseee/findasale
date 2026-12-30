/**
 * Lets a test say what react-query answers, so a page can be rendered in each state it can be in, for a visitor who
 * isn't signed in unless the test sets `session`. Import this before the page. A query without an answer has what it was given as initialData, or is
 * still loading.
 */
import Module from 'node:module';

type Options = { queryKey: any[]; initialData?: unknown };

export const queries: { answer: (options: Options) => object | undefined; asked: any[] } = { answer: () => undefined, asked: [] };

/** Who is signed in, as useAuth says it. */
export const session: { user: { id: string } | null; isLoading: boolean } = { user: null, isLoading: false };

const useAnswer = (options: Options) => {
  queries.asked.push(options);
  const data = options.initialData;
  const answer = { data, isLoading: data === undefined, isError: false, isPlaceholderData: false, ...queries.answer(options) };
  return { isPending: answer.isLoading, ...answer };
};
const client = { invalidateQueries: () => undefined };
const around: Record<string, object> = {
  '@tanstack/react-query': { useQuery: useAnswer, useInfiniteQuery: useAnswer, useMutation: () => ({ mutate: () => undefined }), useQueryClient: () => client },
  '/AuthContext': { useAuth: () => ({ ...session }) },
  '/ToastContext': { useToast: () => ({ showToast: () => undefined }) },
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = function (request, ...rest) {
  const name = Object.keys(around).find((end) => request.endsWith(end));
  return name ? around[name] : load.call(this, request, ...rest);
};
