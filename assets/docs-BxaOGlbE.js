import{N as e,a as t,c as n,d as r,f as i,i as a,k as o,l as s,m as c,n as l,r as u,s as d,t as f,u as p}from"./vir-site-header.element-98VQ7nA-.js";function m(){return[{name:`agent-storm`,description:`Installs and starts agent-storm, a local web app for running AI coding sessions beside a shell in each of your git repos.`,dirName:`agent-storm`},{name:`agent-storm-util`,description:`Node.js helpers shared by agent-storm, its launcher, and its plugins.`,dirName:`agent-storm-util`},{name:`@agent-storm/bot`,description:`Define bots that run on a schedule, do routine work in scripts, and call AI only when needed, inside Agent Storm or on their own.`,dirName:`bot`},{name:`@agent-storm/config`,description:`The type, schema, and file path of a repo's Agent Storm config: its folder settings and its bots.`,dirName:`config`}]}p()({tagName:`vir-docs-page`,state(){return{themeClient:a()}},styles:e`
        :host {
            display: flex;
            flex-direction: column;
            min-height: 100vh;
            color: ${d.ink};
            background: ${d.paper};
            font-family: ${n.body};
        }

        ${s}

        main {
            display: flex;
            justify-content: center;
            flex-grow: 1;
            border-top: 1px solid ${d.line};
        }

        .content {
            ${u};
            display: flex;
            flex-direction: column;
            gap: 32px;
            padding: 56px 0 64px;
        }

        h1 {
            ${t};
            font-size: clamp(3.4rem, 6vw, 5.4rem);
        }

        h2,
        p {
            margin: 0;
        }

        .intro {
            max-width: 640px;
            color: ${d.bodyText};
            font-size: clamp(1rem, 1.24vw, 1.2rem);
        }

        ul {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
            gap: 20px;
            margin: 0;
            padding: 0;
            list-style: none;
        }

        li {
            display: flex;
            flex-direction: column;
            gap: 10px;
            border: 1px solid ${d.line};
            border-radius: 6px;
            padding: 22px 24px;
            background: ${d.paperShade};

            & h2 {
                font-family: ${n.mono};
                font-size: 1.125rem;
            }

            & p {
                flex-grow: 1;
                color: ${d.bodyText};
            }
        }

        .links {
            display: flex;
            flex-wrap: wrap;
            gap: 8px 20px;
            font-weight: 650;
        }

        .more {
            color: ${d.mutedText};
            font-size: 0.875rem;
        }
    `,cleanup({state:e}){e.themeClient.destroy()},render({state:e}){return o`
            <${f.assign({themeClient:e.themeClient})}></${f}>
            <main>
                <div class="content">
                    <h1>Docs</h1>
                    <p class="intro">
                        API reference for each package Agent Storm publishes to npm. To install and
                        run the app itself, start with the setup guide.
                    </p>
                    <ul>
                        ${m().map(e=>o`
                                <li>
                                    <h2>${e.name}</h2>
                                    <p>${e.description}</p>
                                    <div class="links">
                                        <a href=${i(e.dirName)}>
                                            API reference
                                        </a>
                                        <a href=${r(e.name)}>npm</a>
                                    </div>
                                </li>
                            `)}
                    </ul>
                    <p class="more"><a href=${c.readme}>Read the setup guide</a></p>
                </div>
            </main>
            <${l}></${l}>
        `}});