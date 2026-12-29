import {defineConfig} from 'astro/config'
export default defineConfig({
 outDir:process.env.EDITION+'/site/',
 cacheDir:process.env.EDITION+'/cache/',
 build:{format:'file'},devToolbar:{enabled:false},
 vite:{build:{sourcemap:false}}
})
