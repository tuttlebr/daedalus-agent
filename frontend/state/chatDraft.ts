import type { Message } from '@/types/chat';

import { createStore } from 'zustand/vanilla';

type Attachment = NonNullable<Message['attachments']>[number];
interface UploadingFile {
  id: string;
  file: File;
  type: 'image' | 'document' | 'video';
  progress: number;
  error?: string;
}

interface Draft {
  content: string;
  attachments: Attachment[];
  uploading: UploadingFile[];
  selectedCollection: string;
  isSubmitting: boolean;
}

// Callbacks keep the store for the conversation that started the work.
// Files and unsent text never enter conversation persistence or sync.
export function createChatDraft() {
  const store = createStore<Draft>(() => ({
    content: '',
    attachments: [],
    uploading: [],
    selectedCollection: '',
    isSubmitting: false,
  }));
  return {
    store,
    setContent: (value: string | ((current: string) => string)) =>
      store.setState(({ content }) => ({
        content: typeof value === 'string' ? value : value(content),
      })),
    setAttachments: (update: (items: Attachment[]) => Attachment[]) =>
      store.setState(({ attachments }) => ({
        attachments: update(attachments),
      })),
    setUploading: (update: (items: UploadingFile[]) => UploadingFile[]) =>
      store.setState(({ uploading }) => ({ uploading: update(uploading) })),
    setSelectedCollection: (selectedCollection: string) =>
      store.setState({ selectedCollection }),
    setIsSubmitting: (isSubmitting: boolean) =>
      store.setState({ isSubmitting }),
  };
}
