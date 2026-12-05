import { useSearchParams } from "react-router-dom";
import App from "../App.jsx";
import { addressFromSearch, pagePath } from "./address.js";

/**
 * /parent/login. When it was reached from a trip's page (its "Log in to continue" link) the trip's three public words are in the
 * address, and after a successful login the parent goes back to THAT trip's page. The words choose nothing by themselves: the
 * server checks the trip again, and the session is still the parent's own.
 */
export default function ParentLogin() {
  const [params] = useSearchParams();
  const address = addressFromSearch(params);
  return <App initialTab="login" returnTo={address ? `${pagePath(address)}/continue` : null} />;
}
