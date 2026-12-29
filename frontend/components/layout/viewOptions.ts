import {
  IconMessageCircle,
  IconRobot,
  IconSparkles,
} from '@tabler/icons-react';

import type { AppView } from '@/state/uiSettingsStore';

export const viewOptions = {
  chat: { label: 'Chat', Icon: IconMessageCircle },
  create: { label: 'Create', Icon: IconSparkles },
  autonomy: { label: 'Autonomy', Icon: IconRobot },
} satisfies Record<AppView, { label: string; Icon: typeof IconMessageCircle }>;
