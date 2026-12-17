import { readBook } from "../src/hl";
const book = await readBook(0);
console.log("mid", book.mid, "bid", book.bid, "x", book.levels.bids[0]?.[1], "ask", book.ask, "x", book.levels.asks[0]?.[1], "spreadBps", book.spreadBps, "imb", book.imbalance);
