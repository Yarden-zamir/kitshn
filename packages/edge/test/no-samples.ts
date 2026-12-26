import { UsageMeter } from "../src/v3/kernel/usage.ts";

// A request writes itself down by chance (`SAMPLE_READ`). Here it never does, so a test that counts rows is exact.
UsageMeter.random = () => 1;
