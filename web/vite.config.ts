import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

// https://vite.dev/config/
export default defineConfig({
  base: "/pokedex/",
  plugins: [vue()],
  server: {
    host: "0.0.0.0",
    port: 6005,
    watch: {
      // 这些地方的临时文件不用看：编辑器/工具写文件时会先建 .xxx.<pid>.<uuid>.tmpdir 再改名，
      // Windows 上这种目录一旦被删掉，监听就报 EBUSY 把开发服务器带崩（scripts/、out/ 页面本来也不引用）
      ignored: ["**/scripts/**", "**/out/**", "**/.*.tmpdir/**", "**/*.tmp"],
    },
  },
});
