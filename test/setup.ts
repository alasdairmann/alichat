// The connected Instagram account, as Unified Login saves it at login. "me" keeps the tests' "/me/..." URLs as they were.
import { beforeEach } from "vitest";
import { setAccount } from "../src/meta";
beforeEach(() => setAccount("me"));
