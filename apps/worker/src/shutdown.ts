const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Termina cuando `ping` lleva 3 intentos seguidos sin responder: el servicio se ha parado, no es un tropiezo.
export async function untilGone(ping: () => Promise<unknown>): Promise<void> {
  for (let missed = 0; missed < 3;) {
    const answered = await Promise.race([
      ping().then(
        () => true,
        () => false,
      ),
      sleep(2000).then(() => false),
    ]);
    missed = answered ? 0 : missed + 1;
    await sleep(1000);
  }
}
