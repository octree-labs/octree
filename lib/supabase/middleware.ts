import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request,
  });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({
            request,
          });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  // Do not run code between createServerClient and
  // supabase.auth.getUser(). A simple mistake could make it very hard to debug
  // issues with users being randomly logged out.

  // IMPORTANT: DO NOT REMOVE auth.getUser()

  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Skip auth redirect for API routes - they will handle auth internally.
  // Same for OAuth: discovery documents and the token/register/revoke
  // endpoints are public by spec, and /oauth/authorize (+ its decision
  // route) sends signed-out users to login itself, keeping the request.
  const path = request.nextUrl.pathname;
  const isApiRoute = path.startsWith('/api/') || path.startsWith('/.well-known/') || path.startsWith('/oauth/');
  
  if (
    !user &&
    !isApiRoute &&
    !request.nextUrl.pathname.startsWith('/login') &&
    !request.nextUrl.pathname.startsWith('/auth') &&
    // "Open in Octree" imports render their own sign-up landing when logged out.
    // Exactly /import and /import/*; nothing else under a shared prefix.
    !(request.nextUrl.pathname === '/import' || request.nextUrl.pathname.startsWith('/import/')) &&
    // The Refund Policy is a public document: billing emails and the paywall
    // link to it, and a reader must not need an account to see it.
    request.nextUrl.pathname !== '/refund-policy'
  ) {
    const url = request.nextUrl.clone();
    url.pathname = '/auth/login';
    // Preserve destination so the app can continue the flow after login
    url.searchParams.set('next', `${request.nextUrl.pathname}${request.nextUrl.search}`);
    // Use 303 so POST navigations become GET at the login page (prevents 405)
    return NextResponse.redirect(url, { status: 303 });
  }

  // IMPORTANT: You *must* return the supabaseResponse object as it is.
  // If you're creating a new response object with NextResponse.next() make sure to:
  // 1. Pass the request in it, like so:
  //    const myNewResponse = NextResponse.next({ request })
  // 2. Copy over the cookies, like so:
  //    myNewResponse.cookies.setAll(supabaseResponse.cookies.getAll())
  // 3. Change the myNewResponse object to fit your needs, but avoid changing
  //    the cookies!
  // 4. Finally:
  //    return myNewResponse
  // If this is not done, you may be causing the browser and server to go out
  // of sync and terminate the user's session prematurely!

  return supabaseResponse;
}
