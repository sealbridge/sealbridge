export async function mockPhoneHandoff(
  page,
  origin,
  handleRoute = (route, sameOrigin) => (sameOrigin ? route.continue() : route.abort()),
) {
  await page
    .context()
    .route('**/*', (route) => handleRoute(route, new URL(route.request().url()).origin === origin));
  await page.addInitScript(() => {
    const actions = (window.phoneActions = { shares: [], copies: [] });
    Object.defineProperty(navigator, 'share', {
      get: () =>
        actions.shareMode
          ? async (data) => {
              actions.shares.push(data);
              if (actions.shareMode !== 'success') throw new DOMException('', actions.shareMode);
            }
          : undefined,
    });
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        async writeText(value) {
          actions.copies.push(value);
          if (actions.denyCopy) throw new DOMException('', 'NotAllowedError');
        },
      },
    });
  });
}
