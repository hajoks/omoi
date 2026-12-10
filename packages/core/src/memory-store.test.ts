import { createMemoryStore } from "./memory-store.ts";
import { storeContract } from "./testing.ts";

storeContract("memory", (now) => createMemoryStore({ now }));
