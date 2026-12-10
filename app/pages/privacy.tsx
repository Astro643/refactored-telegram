import type { PageMeta } from "../lib/page.ts"
import { ContactLine, Layout } from "../ui/chrome.tsx"

export const meta: PageMeta = {
  title: "Privacy Policy · Controller",
  description: "What Controller collects, why, who it is shared with and how long it is kept.",
  styles: ["/site.css"],
}

export function PrivacyPage() {
  return () => (
    <Layout>
      <div class="page">
        <h1>Privacy Policy</h1>
        <p class="lead">What the Service handles, why, and for how long.</p>
      </div>

      <div class="prose">
        <p class="updated">Last updated: December 10, 2026</p>

        <h2>Who this covers</h2>
        <p>
          This policy applies to this website, its Console, and the Discord bot account the Service operates
          (together, the "Service"). The Service lets a signed-in user describe changes to a Discord server in plain
          language and have an AI agent plan and carry them out.
        </p>

        <h2>What we handle</h2>
        <ul>
          <li>
            <b>Your account.</b> Your email address, your password (stored only as a hash), a display name taken from
            your email, your chosen plan and trial dates, and whether your email is verified. For each signed-in session
            we store a session token, the IP address and the browser details it was created from.
          </li>
          <li>
            <b>Signup abuse prevention.</b> We store a keyed HMAC of the network IP used to create each account (not the
            raw address in this counter) to enforce a limit of three new accounts per network in any 24-hour period.
            The entries are removed by an hourly cleanup after they are 24 hours old, so they may remain for up to about
            25 hours. They are not tied to an account ID.
          </li>
          <li>
            <b>Short-lived abuse controls.</b> Failed-login, password-reset, verification, connector and other rate-limit
            counters are held in server memory and expire within minutes or an hour. They are not written to the
            database.
          </li>
          <li>
            <b>Your requests.</b> The goal you type into the Console and the plan preview drafted from it.
          </li>
          <li>
            <b>Request history.</b> For every request: its status, each step the agent took, the output of every tool it
            used, and its final answer. This includes anything the agent read along the way: the server's name and ID,
            channels, roles, member lists (IDs, usernames, nicknames and roles), recent messages from channels it was
            asked to read, web pages, responses to HTTP requests, and output from the sandbox. It also records the
            actions the agent took, such as bans, kicks and deletions.
          </li>
          <li>
            <b>Sandbox and browser sessions.</b> Shell commands run in an isolated environment and, on the Trial plan,
            web pages open in a headless browser session. Both belong to a single request and are released when it ends.
          </li>
          <li>
            <b>Attached files.</b> Text files you attach are temporarily stored in our database so they can be copied
            into that request's sandbox. The agent may read them as part of the request.
          </li>
          <li>
            <b>Artefacts.</b> Files and links you create, upload, or save from a run are kept in your Artefacts library.
            Free accounts can store five items using up to 5 MB; Trial accounts can store 250 items using up to 50 MB.
            Trial users can share individual items with verified Controller accounts, which can view and download them.
          </li>
          <li>
            <b>Schedules.</b> If you create a scheduled run, we store its prompt, cadence, time zone and next-run time
            with your account so it can run on schedule.
          </li>
          <li>
            <b>Console Ask mode.</b> Messages you send in Ask mode are used to write a reply. We do not store them on
            our servers; the conversation history stays in your browser.
          </li>
        </ul>
        <p>
          We do not continuously read or store the messages members post in your server. The agent reads messages only
          when a request asks it to, and what it reads is kept in that request's history as described above.
        </p>

        <h2>How we use it</h2>
        <p>
          Only to run the Service: to sign you in, to turn your goal into a plan, to carry it out on your server, to run
          schedules you create, to show you the result, to send verification and password-reset emails, and to enforce
          plan limits and prevent abuse.
          We do not sell your data, show advertising, or run third-party analytics scripts on the website.
        </p>

        <h2>Who it is shared with</h2>
        <ul>
          <li>
            <b>Agent model.</b> Your goal, plan and working conversation, including relevant tool outputs, are sent to
            our self-hosted model endpoint. All AI models used by the service run on infrastructure we operate; we do
            not send prompts to third-party AI model providers.
          </li>
          <li>
            <b>Discord.</b> The agent carries out actions on the server you linked through Discord's API. We store the server's ID and name with your account until you disconnect it, and short-lived link codes for up to 10 minutes.
          </li>
          <li>
            <b>Search and research.</b> Search queries are sent to Exa or Parallel, depending on which keys are
            configured. Trial/operator searches prefer Exa; Free searches prefer Parallel, but either may use the other
            when only that provider is configured. Deep-research objectives are sent to Parallel's Task API. Results
            and reports are returned to the run and may appear in its history.
          </li>
          <li>
            <b>Connected apps.</b> If you connect an app, Composio handles the connection and managed authorization.
            Tool searches, action arguments and the data returned by an action pass through Composio; the selected app
            provider receives the requests needed to perform that action. Connected-app credentials are managed by
            Composio rather than stored in our application database.
          </li>
          <li>
            <b>Browsing and HTTP requests.</b> When the agent opens a page or makes an HTTP request, the site it
            contacts receives the request, including any text the agent puts in it, and our servers' network address.
            Trial browser sessions are provided through Steel.
          </li>
          <li>
            <b>Sandbox provider.</b> Shell commands run in an isolated environment provided by Modal. If you attach
            files, their contents are copied into that sandbox for the run.
          </li>
          <li>
            <b>Maileroo.</b> Your email address and the message are sent to our email provider to deliver verification
            and password-reset emails.
          </li>
          <li>
            <b>Better Auth (only if the operator turns it on).</b> If the operator enables Better Auth's hosted
            dashboard, account events such as sign-ups and sign-ins are reported to it for security and analytics.
          </li>
          <li>
            <b>Google Fonts.</b> Pages load the Geist and Geist Mono typefaces from Google Fonts, so Google receives your
            IP address and browser details when a page loads. Google handles that data under its own privacy policy.
          </li>
          <li>
            <b>Hosting.</b> Render hosts the website and Prisma hosts the database (Prisma Postgres), where your account and request
            data is stored. Both may keep standard technical logs such as IP address and request time.
          </li>
        </ul>

        <h2>How long we keep it</h2>
        <ul>
          <li>
            Finished requests, including their steps, tool outputs and results, are deleted automatically 30 days after
            they finish. Run-output copies are deleted with their request; copies saved to Artefacts remain until you
            delete them. Requests still running or waiting for your approval are kept until they finish.
          </li>
          <li>Expired sessions and expired verification and password-reset tokens are deleted automatically.</li>
          <li>
            Attached files are deleted from upload storage when their run finishes, or after two hours if they have not
            been used. Copies in a run's sandbox are removed when the sandbox ends.
          </li>
          <li>Schedules remain until you delete them or delete your account.</li>
          <li>Signup-counter HMACs are removed by an hourly cleanup after they are 24 hours old (within about 25 hours).</li>
          <li>Your account details are kept until you delete your account, which you can do yourself in Settings.</li>
          <li>
            Your browser keeps a list of your last 50 requests and your last 40 chat messages in its local
            storage. They stay on your device, and you can clear them any time in your browser settings.
          </li>
        </ul>

        <h2>Security</h2>
        <p>
          Connections use HTTPS, passwords are stored as hashes, and risky actions pause for your approval before they
          run. No system is perfectly secure, so please use a strong, unique password and keep your Discord account
          secure.
        </p>

        <h2>Your choices</h2>
        <p>
          In Settings you can download the account, Discord connection, schedules, run history, Artefacts and (when
          available) connected-app name data we hold about you as a JSON file, download generated files from the Console,
          delete your request history and its run-output files, manage Artefacts and their shares, disconnect your
          Discord server and connected apps, and delete your account. Deleting your account removes your account details,
          request history, Artefacts and shares, schedules, uploads, server connection and sign-in sessions, and removes
          connected-app authorizations from Composio;
          anything still running is cancelled first.
          You can also stop all Discord activity at any time by removing the bot from your server. For anything
          Settings does not cover, contact us using the details below. Otherwise request history is removed
          automatically after 30 days.
        </p>

        <h2>Children</h2>
        <p>
          The Service is intended for people who meet Discord's minimum age requirement and is not directed at children.
        </p>

        <h2>Changes</h2>
        <p>If we change this policy, we will update the date above. Continued use after a change means you accept it.</p>

        <h2>Contact</h2>
        <p>
          Questions about this policy: <ContactLine />
        </p>
      </div>
    </Layout>
  )
}
