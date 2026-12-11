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
      // scripts/ 和 out/ 只在命令行里用，页面不引用：别让它们的临时文件把开发服务器的监听弄崩
      ignored: ["**/scripts/**", "**/out/**"],
    },
  },
});
