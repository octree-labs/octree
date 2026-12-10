import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Sign up',
  description:
    'Create an Octree account for AI-assisted LaTeX writing and PDF compilation. Editor access is subject to onboarding and plan requirements.',
  alternates: { canonical: '/auth/sign-up' },
  robots: { index: true, follow: true },
  openGraph: {
    title: 'Sign up | Octree',
    description:
      'Create an Octree account for AI-assisted LaTeX writing and PDF compilation. Editor access is subject to onboarding and plan requirements.',
    url: '/auth/sign-up',
  },
};

export default function SignUpLayout({ children }: { children: React.ReactNode }) {
  return children;
}
