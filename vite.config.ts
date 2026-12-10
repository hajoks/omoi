import { defineConfig } from "vite-plus";

export default defineConfig({
	fmt: { useTabs: true },
	lint: {
		options: { typeAware: true, typeCheck: true },
	},
	test: { include: ["packages/**/*.test.ts", "e2e/**/*.test.ts"] },
});
