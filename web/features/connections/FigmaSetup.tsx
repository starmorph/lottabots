import { AppIcon } from './AppIcon'

/** Setup guidance only. Registration credentials stay in server configuration. */
export function FigmaSetup({statusMessage}:{statusMessage?:string}) {
  return <section className="cn-stack" aria-label="Figma setup">
    <div className="cn-detail-heading"><AppIcon pluginId="figma" large/><div><h3>Set up Figma</h3><p className="cn-help">Needs administrator setup</p></div></div>
    <p className="cn-copy" role="status">{statusMessage}</p>
    <ol className="cn-copy cn-setup-steps">
      <li>Your administrator requests approval for LottaBots as a custom Figma MCP client.</li>
      <li>After approval, they register this server’s callback URL and configure the approved client on the server.</li>
      <li>Refresh Connections, choose Connect, and sign in to Figma. Then choose which bots get access.</li>
    </ol>
    <p className="cn-copy"><a className="cn-setup-link" href="https://developers.figma.com/docs/figma-mcp-server/#connect-the-mcp-server-to-your-editor" target="_blank" rel="noreferrer">Figma client requirements and waitlist</a></p>
    <p className="cn-help">Figma controls client approval and account permissions. Connecting an account does not grant bots access. Tools that change files require write access.</p>
  </section>
}
