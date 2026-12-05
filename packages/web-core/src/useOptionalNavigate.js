import { useInRouterContext, useNavigate } from "react-router-dom";

/** The router's navigate when the component is inside one (it always is in the app); null in a bare unit test. */
export function useOptionalNavigate() {
  const inRouter = useInRouterContext(); // fixed for the life of the component, so the hook order never changes
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return inRouter ? useNavigate() : null;
}
