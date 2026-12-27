import { render } from "preact";
import { App } from "./App";
import { PopoutApp } from "./components/PopoutApp";
import "./styles.css";

const isPopout = new URLSearchParams(window.location.search).get("popout") === "1";
render(isPopout ? <PopoutApp /> : <App />, document.getElementById("app")!);
