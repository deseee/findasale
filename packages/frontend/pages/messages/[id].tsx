import React, { useState, useEffect, useRef, ReactNode } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import { useAuth } from '../../components/AuthContext';
import { useToast } from '../../components/ToastContext';
import Layout from '../../components/Layout';
import QuickReplyPicker from '../../components/QuickReplyPicker';
import { loginPath } from '../../lib/loginArrival';

interface Message {
  id: string;
  body: string;
  isRead: boolean;
  createdAt: string;
  sender: { id: string; name: string };
  item?: { id: string; title: string } | null; // NEW (ADR-097)
}

interface ConversationDetail {
  conversation: {
    id: string;
    shopperUser: { id: string; name: string };
    organizer: { id: string; businessName: string; userId: string };
    sale?: { id: string; title: string };
  };
  messages: Message[];
}

const MessageThreadPage = () => {
  const router = useRouter();
  const { id } = router.query;
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [body, setBody] = useState('');
  const bottomRef = useRef<HTMLDivElement>(null);

  const { data, isLoading, isError } = useQuery<ConversationDetail>({
    queryKey: ['messages', 'thread', id],
    queryFn: async () => {
      const res = await api.get(`/messages/${id}`);
      return res.data;
    },
    enabled: !!id && !!user,
    refetchInterval: 5_000,
  });

  const sendMutation = useMutation({
    mutationFn: async (text: string) => {
      await api.post(`/messages/${id}/reply`, { body: text });
    },
    onSuccess: () => {
      setBody('');
      showToast('Message sent!', 'success');
      queryClient.invalidateQueries({ queryKey: ['messages', 'thread', id] });
      queryClient.invalidateQueries({ queryKey: ['messages', 'conversations'] });
      queryClient.invalidateQueries({ queryKey: ['messages', 'unread-count'] });
    },
    onError: (error: any) => {
      const errorMsg = error.response?.data?.message || 'Failed to send message. Please try again.';
      showToast(errorMsg, 'error');
    },
  });

  // Scroll to bottom when messages load or update
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [data?.messages]);

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!body.trim() || sendMutation.isPending) return;
    sendMutation.mutate(body.trim());
  };

  if (!user) {
    return (
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 flex items-center justify-center p-8">
        <Head><title>Messages. FindA.Sale</title></Head>
        <Link href={loginPath(router.asPath)} className="px-6 py-3 bg-amber-600 text-white rounded-lg font-semibold">Log in</Link>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 flex items-center justify-center">
        <Head><title>Messages. FindA.Sale</title></Head>
        <div className="text-center">
          <div className="animate-spin w-8 h-8 rounded-full border-2 border-amber-600 border-t-transparent mx-auto mb-4" />
          <p className="text-warm-600 dark:text-warm-400">Loading conversation...</p>
        </div>
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 flex items-center justify-center p-8">
        <Head><title>Messages. FindA.Sale</title></Head>
        <div className="text-center">
          <p className="text-warm-600 dark:text-warm-400 mb-6">Conversation not found.</p>
          <Link href="/messages" className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-semibold py-2 px-6 rounded-lg transition-colors">
            Back to messages
          </Link>
        </div>
      </div>
    );
  }

  const { conversation, messages } = data;
  const otherName = user.roles?.includes('ORGANIZER')
    ? conversation.shopperUser.name
    : conversation.organizer.businessName;

  return (
    <div className="flex flex-col min-h-[calc(100dvh-5.75rem)] lg:min-h-[calc(100dvh-4rem)] bg-warm-50 dark:bg-gray-900">
      <Head>
        <title>{`${otherName ?? ''}. Messages. FindA.Sale`}</title>
      </Head>

      {/* Header */}
      <div className="bg-white dark:bg-gray-800 border-b border-warm-200 dark:border-gray-700 px-4 py-3 flex items-center gap-3 sticky top-24 lg:top-16 z-10 before:content-[''] before:absolute before:inset-x-0 before:-top-0.5 before:h-0.5 before:bg-warm-50 dark:before:bg-gray-900 lg:before:hidden">
        <Link href="/messages" className="text-warm-500 dark:text-warm-400 hover:text-warm-900 dark:text-warm-100 p-1 -ml-1" aria-label="Back">
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
        </Link>
        <div className="w-8 h-8 rounded-full bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center text-amber-700 dark:text-amber-300 font-bold text-sm flex-shrink-0">
          {otherName.charAt(0).toUpperCase()}
        </div>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-warm-900 dark:text-warm-100 truncate">{otherName}</p>
          {conversation.sale && (
            <Link href={`/sales/${conversation.sale.id}`} className="text-xs text-amber-600 hover:underline truncate block">
              {conversation.sale.title}
            </Link>
          )}
        </div>
      </div>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3 pb-40 md:pb-28">
        {messages.length === 0 && (
          <p className="text-center text-warm-500 text-sm py-8">No messages yet. Send one below.</p>
        )}
        {messages.map((msg) => {
          const isMine = msg.sender.id === user.id;
          return (
            <div key={msg.id} className={`flex w-full ${isMine ? 'justify-end pr-2' : 'justify-start'}`}>
              <div
                className={`max-w-[75%] break-words px-4 py-2.5 rounded-2xl text-sm leading-snug ${
                  isMine
                    ? 'bg-amber-600 text-white rounded-br-sm'
                    : 'bg-white dark:bg-gray-800 text-warm-900 dark:text-warm-100 border border-warm-200 dark:border-gray-700 rounded-bl-sm'
                }`}
              >
                {msg.item && (
                  <div className={`text-[10px] font-medium mb-1 ${isMine ? 'text-amber-100' : 'text-amber-600'}`}>
                    Re: {msg.item.title}
                  </div>
                )}
                {msg.body}
                <div className={`text-[10px] mt-1 ${isMine ? 'text-amber-200' : 'text-warm-500'}`}>
                  {new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </div>
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {/* Input */}
      <form
        onSubmit={handleSend}
        className="fixed bottom-[calc(3.5rem+env(safe-area-inset-bottom,0px))] md:bottom-0 left-0 right-0 bg-white dark:bg-gray-800 border-t border-warm-200 dark:border-gray-600 shadow-[0_-4px_12px_rgba(0,0,0,0.12)] dark:shadow-[0_-4px_12px_rgba(0,0,0,0.45)] px-4 pt-3 pb-3 md:pb-6 z-20"
      >
        <div className="flex gap-2 items-end">
          <QuickReplyPicker onSelect={(text) => setBody(text)} />
          <div className="flex-1 flex gap-2 items-end">
            <textarea
              value={body}
              onChange={e => setBody(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (body.trim()) sendMutation.mutate(body.trim());
                }
              }}
              rows={1}
              placeholder="Type a message…"
              className="flex-1 resize-none rounded-xl border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 px-3 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 bg-warm-50 dark:bg-gray-900 max-h-28 overflow-y-auto"
            />
            <button
              type="submit"
              disabled={!body.trim() || sendMutation.isPending}
              className="w-10 h-10 rounded-full bg-amber-600 dark:bg-amber-700 text-white flex items-center justify-center disabled:opacity-50 hover:bg-amber-700 dark:hover:bg-amber-600 transition-colors flex-shrink-0"
              aria-label="Send message"
            >
              {sendMutation.isPending ? (
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
              ) : (
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" />
                </svg>
              )}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};

MessageThreadPage.getLayout = (page: ReactNode) => (
  <Layout noFooter={true}>{page}</Layout>
);

export default MessageThreadPage;
